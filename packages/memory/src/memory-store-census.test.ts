/**
 * S4c round 2: the census of every public method a shipped memory store offers (lead ruling: one boundary for every value a
 * call takes from a caller). Three rounds found the paths that skipped `memoryTenantPrimitive` one at a time (`put`, then
 * `putExact` and the restore, then `updateBlock` and `detachBlock`); this file closes the class instead of the instance.
 *
 * 1. THE SOURCE CENSUS. Every class in `stores/memory.ts` and `backends/` that implements `MemoryStore` or `MemoryConnector`,
 *    and the tenant view (`createTenantScopedMemoryStore`), is parsed with the TypeScript compiler, and each public method is
 *    listed. A method that takes a parameter must be in `PROBES` (it takes a scope, a tenant id, an `agentIds` entry or a
 *    record, block or link id from its caller, and each such value is probed below) or in `TAKES_NO_CALLER_ID` (a commented
 *    list of the few that take something else). A method with none must be in `NO_PARAMETERS`. A new method fails here until
 *    it is classified, so the next path that takes such a value cannot ship unchecked.
 * 2. THE BEHAVIOURAL CENSUS. Each store family (in-memory, file, SQLite-vector, the read-only bundle store, the tenant view
 *    over the in-memory store, and the 28 driver builds with their service counted) is called through every probe of every
 *    method it has, with a boxed `String`, an array (what `JSON.parse` gives) and an object whose `toJSON` returns the string,
 *    in both tenancies. Each call must throw the boundary's refusal (its `TypeError`, or `MemoryScopeError` for a tenant call in
 *    `multi-tenant`) before the store reads anything (its maps, a file store's load, a database's statements, counted) and leave
 *    the store as it was: the same records, blocks (versions included), links and operation log, the same file bytes, and a
 *    driver's service never reached. The one exception is the lead's earlier S4c ruling for a restore,
 *    whose refusal writes exactly one `snapshot.restore` entry naming it (`metadata.restoreRefused`).
 * 3. THE HELPERS. Every exported function of the store layer that takes such a value is listed the same way; each runs the
 *    boundary (`HELPER_PROBES`, each probed) or is named in `ONLY_HIDE` with the reason it needs none (a per-record
 *    predicate that only hides, a pure function of held state, or one that reaches records only through a probed method).
 *
 * 4. THE ACTOR POSITIONS (round 3). Every logged write also takes the operation actor whose `agentId` and `userId` its log
 *    entry records. The source census lists each method with an `actor` parameter, or options whose type carries one; each
 *    must have an actor probe, and every family is probed there as above: the actor's ids refuse before anything is read or
 *    written, and a refused restore given one writes no entry at all.
 * 5. THE METADATA ID POSITIONS (round 3). Every key memory code reads off a `metadata` object is listed from the source; each
 *    is an id position (`METADATA_ID_POSITIONS`, probed on every family's `put`, `putExact` and consolidation apply, and on
 *    `createLink`) or is named in `METADATA_NOT_ID` with what it holds. The store layer's own list must equal this one.
 *
 * Removing the boundary from any one method, actor or metadata position turns this file red (the round's mutants:
 * `scripts/mutants.py` in the S4c round-2 and round-3 scratch). Core's `SqliteMemoryStore` and Vertex: core
 * `memory-store-census.test.ts`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";

import * as memory from "./index.js";
import * as portableState from "./stores/memory-portable-state.js";
import * as adminRecords from "./stores/memory-administrator-records.js";
import * as heldIds from "./stores/memory-held-tenant-ids.js";
import * as refusals from "./stores/memory-tenant-refusals.js";
import * as callIds from "./stores/memory-call-ids.js";
import * as metadataIdsModule from "./stores/memory-metadata-ids.js";
import { diagnosticCallerQuery, memoryCallerQueryCopy, memoryCallerQueryTenancy, memoryCaptureDeleteCall, memoryDeleteCallAfterStoreDelete, memoryDiscardHeldDeleteCall, memoryRecapTenancyOf, memoryRecordWithDeclaredIds, predicatePairCaller } from "./stores/memory-tenant-gate.js";
import { memoryOperationHasErasureResidual, memoryOperationHeldUnknownOrgInPlace, memoryOperationHoldsErasedText, memoryOperationMentionedIds, rekeyTombstoneAuditEntryIds, stripTombstoneAuditMarks, tombstoneAuditEntryFields, tombstoneAuditMetadata, verifyMemoryFileAuditErasure } from "./stores/memory-audit-erasure.js";
import {
  AzureAISearchMemoryStore,
  CassandraMemoryStore,
  ChromaMemoryStore,
  DatabricksVectorSearchMemoryStore,
  ElasticMemoryStore,
  FaissMemoryStore,
  FalkorDbMemoryStore,
  FileMemoryStore,
  InMemoryMemoryStore,
  KuzuLocalMemoryStore,
  KuzuMemoryStore,
  LanceDbMemoryStore,
  MemgraphMemoryStore,
  MemoryScopeError,
  MemorySnapshotBundleStore,
  MilvusMemoryStore,
  MochowMemoryStore,
  MongoDbMemoryStore,
  MySqlMemoryStore,
  Neo4jMemoryStore,
  NeptuneAnalyticsMemoryStore,
  NeptuneMemoryStore,
  OpenSearchMemoryStore,
  PgVectorMemoryStore,
  PineconeMemoryStore,
  QdrantMemoryStore,
  RedisMemoryStore,
  S3VectorsMemoryStore,
  SqliteVectorMemoryStore,
  TurbopufferMemoryStore,
  UpstashVectorMemoryStore,
  WeaviateMemoryStore,
  createBitemporalEnvelope,
  createTenantScopedMemoryStore,
  type MemoryRecord,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions
} from "./index.js";

const SRC = path.dirname(fileURLToPath(import.meta.url));
const MODES = ["multi-tenant", "single-org"] as const;
type Mode = (typeof MODES)[number];
const NO_LEGS = { embedder: null, lexical: null } as const;
const ADA = { ownerId: "ada", orgId: "acme" } as const;
const ADMIN = { userId: "platform-admin" } as const;

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-store-census-"));
  dirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------------------------------------------------------
// The values a probe gives in place of a string, and what refuses them.
// ---------------------------------------------------------------------------------------------------------------------------

/** A value that is not a primitive standing for the string `s`: `[label, make]`. */
const VALUES: ReadonlyArray<readonly [string, (s: string) => unknown]> = [
  ["new String(s)", (s) => new String(s)],
  ["[s] (as JSON.parse gives)", (s) => [s]],
  ["{ toJSON: () => s }", (s) => ({ toJSON: () => s })]
];
/**
 * S4c polish: an operation actor's `agentId` and `userId` are non-empty strings, or absent, so an actor
 * position is also probed with each primitive that is not one. A mutant that takes any primitive there again turns this red.
 */
const ACTOR_VALUES: ReadonlyArray<readonly [string, (s: string) => unknown]> = [
  ["5", () => 5],
  ["null", () => null],
  ["true", () => true],
  ["5n", () => 5n],
  ["Symbol(s)", (s) => Symbol(s)],
  ['""', () => ""]
];
/** The values a probe with `label` is given: an actor position takes ACTOR_VALUES too. */
const valuesFor = (label: string): ReadonlyArray<readonly [string, (s: string) => unknown]> => (/(^|\.)actor\.(agentId|userId)/.test(label) ? [...VALUES, ...ACTOR_VALUES] : VALUES);

/** The boundary's refusal: its `TypeError` (each message form the boundary writes), or `MemoryScopeError` for a tenant call. */
function isBoundaryRefusal(error: unknown): boolean {
  if (error instanceof MemoryScopeError) return /compares .+ as a string, and it was given (an object|a function)\./.test(error.message);
  if (!(error instanceof TypeError)) return false;
  return (
    /^A memory \w+ compares .+ as a string; it was given (an object|a function)\.$/.test(error.message) ||
    /^A memory \w+ compares its actor\.(agentId|userId) as a string; it was given (null|a number|a boolean|a bigint|a symbol)\.$/.test(error.message) ||
    /^A memory \w+ compares its actor\.(agentId|userId) as a non-empty string; it was given an empty string\.$/.test(error.message) ||
    /^\w+ keeps an? (record|block|link|operation)'s .+ only as .+, so it \w+ nothing: .+ is not one; it was given (an object|a function)\.$/.test(error.message) ||
    /^(restoreSnapshot|importPortableState) keeps a record's metadata\..+ only as a primitive \(a string\), so it (restored|imported) nothing: record \d+'s metadata\..+ is not one; it was given (an object|a function)\. Repair the record in the store it was exported from with omega memory repair-tenant-ids \(or repairMemoryHeldTenantIds\), then export again\.$/.test(error.message) ||
    /^rewriteHeldTenantIds writes record .+ only as a primitive \(a string\), so it wrote nothing: its target is not one; it was given an object\.$/.test(error.message)
  );
}

// ---------------------------------------------------------------------------------------------------------------------------
// The probes: for each method that takes such a value, one call per argument position that holds one.
// ---------------------------------------------------------------------------------------------------------------------------

/** The ids of what a seeded store holds, for a probe to name. */
interface Seeded {
  readonly recordId: string;
  readonly blockId: string;
  readonly linkId: string;
  /** The store's own export, taken when it was seeded, for a restore probe to tamper with. */
  readonly bundle?: Record<string, unknown[]>;
}
type RestoreState = { operations: Array<{ kind: string; metadata?: Record<string, unknown> }> };
type AnyStore = Record<string, (...args: unknown[]) => Promise<unknown> | unknown>;
type Probe = readonly [label: string, call: (store: AnyStore, bad: (s: string) => unknown, seeded: Seeded) => unknown];

const note = (extra: Record<string, unknown> = {}) => ({ scope: "user", ...ADA, content: "ada wants refunds by card", tags: [], importance: 0.5, ...extra });
const exact = (seeded: Seeded, extra: Record<string, unknown> = {}) => ({ ...note(), id: seeded.recordId, createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z", ...extra });
const envelope = () => createBitemporalEnvelope({ validFrom: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:00.000Z" });
/** The store's own export (taken when it was seeded) with one field of its first item of `list` replaced, for a restore probe. */
function tamperedBundle(seeded: Seeded, list: "records" | "blocks" | "links" | "operations", field: string, value: unknown): unknown {
  const bundle = seeded.bundle!;
  const items = [...(bundle[list] ?? [])] as Record<string, unknown>[];
  items[0] = { ...items[0], [field]: value };
  return { ...bundle, [list]: items };
}

/**
 * The id positions of a record's `metadata` that memory code reads (round 3), as this census finds them; the store layer's
 * `MEMORY_RECORD_METADATA_ID_POSITIONS` must name exactly these. `list`: the key may hold a list of ids (each entry checked).
 */
const METADATA_ID_POSITIONS: ReadonlyArray<{ readonly path: readonly string[]; readonly list?: boolean }> = [
  { path: ["supersedes"], list: true },
  { path: ["supersededBy"] },
  { path: ["omegaTemporal", "supersedes"] },
  { path: ["omegaTemporal", "supersededBy"] },
  { path: ["omegaTemporal", "openDecisionId"] },
  { path: ["provenance", "writerAgentId"] },
  { path: ["provenance", "sessionId"] },
  { path: ["provenance", "reviewId"] },
  { path: ["contradicts_peer_id"] },
  { path: ["migratedRecordId"] },
  { path: ["migratedFromScope"] },
  { path: ["evalItemId"] },
  { path: ["toolCallId"] },
  { path: ["institutional", "decisionReceiptId"] },
  { path: ["source", "sessionId"] },
  { path: ["source", "speaker"] },
  { path: ["fact", "sourceRecordIds"], list: true },
  { path: ["fact", "sourceSpans", "[]", "recordId"] },
  { path: ["fact", "eventTime", "sourceRecordId"] },
  { path: ["fact", "validity", "supersededBy"] },
  { path: ["sessionId"] }
];
/** `metadata` holding `value` at `path` (nested objects on the way), and a list entry for a list position. */
function metadataAt(path: readonly string[], value: unknown): Record<string, unknown> {
  return path.reduceRight<unknown>((inner, key) => key === "[]" ? [inner] : ({ [key]: inner }), value) as Record<string, unknown>;
}
/**
 * One probe per metadata id position (and per list entry), for a method that takes a record: `[label, make record]`. A list
 * position holds an array of ids honestly, so its whole-value probe gives a boxed `String` where the value would be an array.
 */
function metadataProbes(take: (s: AnyStore, metadata: Record<string, unknown>, seeded: Seeded) => unknown): Probe[] {
  const whole = (position: { readonly list?: boolean }, value: unknown): unknown => (position.list === true && Array.isArray(value) ? new String(value[0]) : value);
  return METADATA_ID_POSITIONS.flatMap((position): Probe[] => [
    [`record.metadata.${position.path.join(".")}`, (s, bad, seeded) => take(s, metadataAt(position.path, whole(position, bad("mem-other"))), seeded)],
    ...(position.list === true ? [[`record.metadata.${position.path.join(".")}[0]`, (s, bad, seeded) => take(s, metadataAt(position.path, [bad("mem-other")]), seeded)] as Probe] : [])
  ]);
}
const BAD_AGENT = (bad: (s: string) => unknown) => ({ agentId: bad("a1") });
const BAD_USER = (bad: (s: string) => unknown) => ({ userId: bad("platform-admin") });

/** The bounded read (`Symbol.for("omega.memory.findLive")`): its scope, identity, session id and record ids. */
const findLiveOf = (s: AnyStore) => (s as unknown as Record<symbol, (query: unknown) => Promise<unknown>>)[Symbol.for("omega.memory.findLive")]!;
const FIND_LIVE_PROBES: readonly Probe[] = [
  ["query.scope", (s, bad) => findLiveOf(s).call(s, { scope: bad("user"), identity: ADA })],
  ["query.identity.ownerId", (s, bad) => findLiveOf(s).call(s, { identity: { ...ADA, ownerId: bad("ada") } })],
  ["query.sessionId", (s, bad) => findLiveOf(s).call(s, { sessionId: bad("s1"), identity: ADA })],
  ["query.ids[0]", (s, bad, seeded) => findLiveOf(s).call(s, { ids: [bad(seeded.recordId)], identity: ADA })]
];
/** The dreaming engine's selective rollback (`Symbol.for("omega.memory.applyDreamRollback")`): each record id it deletes or restores. */
const dreamRollbackOf = (s: AnyStore) => (s as unknown as Record<symbol, (patch: unknown) => Promise<unknown>>)[Symbol.for("omega.memory.applyDreamRollback")]!;
const DREAM_ROLLBACK_PROBES: readonly Probe[] = [
  ["patch.deleteIds[0]", (s, bad, seeded) => dreamRollbackOf(s).call(s, { deleteIds: [bad(seeded.recordId)], restoreUpdated: [], restorePurged: [] })],
  ["patch.restoreUpdated[0].id", (s, bad, seeded) => dreamRollbackOf(s).call(s, { deleteIds: [], restoreUpdated: [{ id: bad(seeded.recordId), before: {} }], restorePurged: [] })],
  ["patch.restorePurged[0].id", (s, bad, seeded) => dreamRollbackOf(s).call(s, { deleteIds: [], restoreUpdated: [], restorePurged: [{ id: bad(seeded.recordId) }] })]
];
const PROBES: Readonly<Record<string, readonly Probe[]>> = {
  put: [
    ["record.orgId", (s, bad) => s["put"]!(note({ orgId: bad("acme") }))],
    ["record.scope", (s, bad) => s["put"]!(note({ scope: bad("user") }))],
    ["opts.actor.agentId", (s, bad) => s["put"]!(note(), { actor: BAD_AGENT(bad) })],
    ["opts.actor.userId", (s, bad) => s["put"]!(note(), { actor: BAD_USER(bad) })],
    ...metadataProbes((s, metadata) => s["put"]!(note({ metadata })))
  ],
  putExact: [
    ["record.orgId", (s, bad, seeded) => s["putExact"]!(exact(seeded, { orgId: bad("acme") }))],
    ["record.id", (s, bad, seeded) => s["putExact"]!(exact(seeded, { id: bad(seeded.recordId) }))],
    ...metadataProbes((s, metadata, seeded) => s["putExact"]!(exact(seeded, { metadata })))
  ],
  search: [
    ["query.scopes[0]", (s, bad) => s["search"]!({ text: "refunds", scopes: [bad("user")], ...ADA })],
    ["query.ownerId", (s, bad) => s["search"]!({ text: "refunds", scopes: ["user"], ...ADA, ownerId: bad("ada") })]
  ],
  list: [
    ["scope", (s, bad) => s["list"]!(bad("user"), { identity: ADA })],
    ["identity.ownerId", (s, bad) => s["list"]!(undefined, { identity: { ...ADA, ownerId: bad("ada") } })]
  ],
  "[MEMORY_FIND_LIVE_SYMBOL]": FIND_LIVE_PROBES,
  '[Symbol.for("omega.memory.findLive")]': FIND_LIVE_PROBES,
  "[MEMORY_APPLY_DREAM_ROLLBACK_SYMBOL]": DREAM_ROLLBACK_PROBES,
  get: [
    ["id", (s, bad, seeded) => s["get"]!(bad(seeded.recordId), { identity: ADA })],
    ["identity.ownerId", (s, bad, seeded) => s["get"]!(seeded.recordId, { identity: { ...ADA, ownerId: bad("ada") } })],
    ["identity.orgId", (s, bad, seeded) => s["get"]!(seeded.recordId, { identity: { ...ADA, orgId: bad("acme") } })]
  ],
  update: [
    ["id", (s, bad, seeded) => s["update"]!(bad(seeded.recordId), { content: "changed" }, { identity: ADA })],
    ["identity.ownerId", (s, bad, seeded) => s["update"]!(seeded.recordId, { content: "changed" }, { identity: { ...ADA, ownerId: bad("ada") } })],
    ["identity.orgId", (s, bad, seeded) => s["update"]!(seeded.recordId, { content: "changed" }, { identity: { ...ADA, orgId: bad("acme") } })],
    ["opts.actor.agentId", (s, bad, seeded) => s["update"]!(seeded.recordId, { content: "changed" }, { identity: ADA, actor: BAD_AGENT(bad) })],
    ["opts.actor.userId", (s, bad, seeded) => s["update"]!(seeded.recordId, { content: "changed" }, { identity: ADA, actor: BAD_USER(bad) })],
    ...metadataProbes((s, metadata, seeded) => s["update"]!(seeded.recordId, { metadata }, { identity: ADA }))
  ],
  history: [
    ["id", (s, bad, seeded) => s["history"]!(bad(seeded.recordId), { identity: ADA })],
    ["identity.ownerId", (s, bad, seeded) => s["history"]!(seeded.recordId, { identity: { ...ADA, ownerId: bad("ada") } })],
    ["identity.orgId", (s, bad, seeded) => s["history"]!(seeded.recordId, { identity: { ...ADA, orgId: bad("acme") } })]
  ],
  delete: [
    ["id", (s, bad, seeded) => s["delete"]!(bad(seeded.recordId), { identity: ADA })],
    ["identity.ownerId", (s, bad, seeded) => s["delete"]!(seeded.recordId, { identity: { ...ADA, ownerId: bad("ada") } })],
    ["opts.actor.agentId", (s, bad, seeded) => s["delete"]!(seeded.recordId, { identity: ADA, actor: BAD_AGENT(bad) })],
    ["opts.actor.userId (the administrator's delete)", (s, bad, seeded) => s["delete"]!(seeded.recordId, { allTenants: true, actor: { userId: bad("platform-admin") } })]
  ],
  createBlock: [
    ["block.ownerId", (s, bad) => s["createBlock"]!({ label: "core", content: "x", scope: "user", ownerId: bad("ada") })],
    ["block.agentIds[0]", (s, bad) => s["createBlock"]!({ label: "core", content: "x", scope: "user", agentIds: [bad("a3")] })],
    ["block.scope", (s, bad) => s["createBlock"]!({ label: "core", content: "x", scope: bad("user") })],
    ["actor.agentId", (s, bad) => s["createBlock"]!({ label: "core", content: "x", scope: "user" }, BAD_AGENT(bad))]
  ],
  updateBlock: [
    ["id", (s, bad, seeded) => s["updateBlock"]!(bad(seeded.blockId), { label: "renamed" })],
    ["patch.ownerId", (s, bad, seeded) => s["updateBlock"]!(seeded.blockId, { ownerId: bad("bob") })],
    ["patch.workspaceId", (s, bad, seeded) => s["updateBlock"]!(seeded.blockId, { workspaceId: bad("w2") })],
    ["patch.agentIds[0]", (s, bad, seeded) => s["updateBlock"]!(seeded.blockId, { agentIds: [bad("a9")] })],
    ["actor.agentId", (s, bad, seeded) => s["updateBlock"]!(seeded.blockId, { label: "renamed" }, BAD_AGENT(bad))]
  ],
  attachBlock: [
    ["id", (s, bad, seeded) => s["attachBlock"]!(bad(seeded.blockId), "a3")],
    ["agentId", (s, bad, seeded) => s["attachBlock"]!(seeded.blockId, bad("a3"))],
    ["actor.userId", (s, bad, seeded) => s["attachBlock"]!(seeded.blockId, "a3", BAD_USER(bad))]
  ],
  detachBlock: [
    ["id", (s, bad, seeded) => s["detachBlock"]!(bad(seeded.blockId), "a1")],
    ["agentId", (s, bad, seeded) => s["detachBlock"]!(seeded.blockId, bad("a1"))],
    ["actor.agentId", (s, bad, seeded) => s["detachBlock"]!(seeded.blockId, "a1", BAD_AGENT(bad))]
  ],
  listBlocks: [
    ["filter.ids[0]", (s, bad, seeded) => s["listBlocks"]!({ ids: [bad(seeded.blockId)] })],
    ["filter.agentId", (s, bad) => s["listBlocks"]!({ agentId: bad("a1") })],
    ["filter.ownerId", (s, bad) => s["listBlocks"]!({ ownerId: bad("ada") })],
    ["filter.scope", (s, bad) => s["listBlocks"]!({ scope: bad("user") })]
  ],
  createLink: [
    ["link.sourceId", (s, bad, seeded) => s["createLink"]!({ sourceId: bad(seeded.recordId), targetId: seeded.blockId, kind: "supports" })],
    ["link.targetId", (s, bad, seeded) => s["createLink"]!({ sourceId: seeded.recordId, targetId: bad(seeded.blockId), kind: "supports" })],
    ["link.metadata.alsoRejectedRecordId", (s, bad, seeded) => s["createLink"]!({ sourceId: seeded.recordId, targetId: seeded.blockId, kind: "supports", metadata: { alsoRejectedRecordId: bad(seeded.recordId) } })],
    ["actor.agentId", (s, bad, seeded) => s["createLink"]!({ sourceId: seeded.recordId, targetId: seeded.blockId, kind: "supports" }, BAD_AGENT(bad))]
  ],
  deleteLink: [
    ["id", (s, bad, seeded) => s["deleteLink"]!(bad(seeded.linkId))],
    ["actor.agentId", (s, bad, seeded) => s["deleteLink"]!(seeded.linkId, BAD_AGENT(bad))]
  ],
  readAccessLog: [
    ["identity.orgId", (s, bad) => s["readAccessLog"]!({ identity: { orgId: bad("acme") } })],
    ["identity.ownerId", (s, bad) => s["readAccessLog"]!({ identity: { orgId: "acme", ownerId: bad("ada") } })]
  ],
  listOperations: [
    ["filter.memoryId", (s, bad, seeded) => s["listOperations"]!({ memoryId: bad(seeded.recordId) })],
    ["filter.blockId", (s, bad, seeded) => s["listOperations"]!({ blockId: bad(seeded.blockId) })],
    ["filter.linkId", (s, bad, seeded) => s["listOperations"]!({ linkId: bad(seeded.linkId) })],
    ["filter.actorAgentId", (s, bad) => s["listOperations"]!({ actorAgentId: bad("a1") })]
  ],
  project: [
    ["options.scope", (s, bad) => s["project"]!({ scope: bad("user") })],
    ["options.ownerId", (s, bad) => s["project"]!({ ownerId: bad("ada") })]
  ],
  snapshot: [
    ["options.scope", (s, bad) => s["snapshot"]!({ scope: bad("user") })],
    ["options.agentId", (s, bad) => s["snapshot"]!({ agentId: bad("a1") })]
  ],
  exportSnapshot: [
    ["options.scope", (s, bad) => s["exportSnapshot"]!({ scope: bad("user") })],
    ["options.workspaceId", (s, bad) => s["exportSnapshot"]!({ workspaceId: bad("w1") })]
  ],
  restoreSnapshot: [
    ["bundle.records[0].orgId", (s, bad, seeded) => s["restoreSnapshot"]!(tamperedBundle(seeded, "records", "orgId", bad("acme")), { allowFingerprintMismatch: true, actor: ADMIN })],
    ["bundle.blocks[0].ownerId", (s, bad, seeded) => s["restoreSnapshot"]!(tamperedBundle(seeded, "blocks", "ownerId", bad("ada")), { allowFingerprintMismatch: true, actor: ADMIN })],
    ["bundle.links[0].sourceId", (s, bad, seeded) => s["restoreSnapshot"]!(tamperedBundle(seeded, "links", "sourceId", bad(seeded.recordId)), { allowFingerprintMismatch: true, actor: ADMIN })],
    ["bundle.operations[0].memoryId (replaceOperations)", (s, bad, seeded) => s["restoreSnapshot"]!(tamperedBundle(seeded, "operations", "memoryId", bad(seeded.recordId)), { allowFingerprintMismatch: true, replaceOperations: true, actor: ADMIN })],
    // S4c polish (lead ruling 117(3), decision 4 flipped): a bundle record's metadata ids, each position, as a put's.
    ...metadataProbes((s, metadata, seeded) => s["restoreSnapshot"]!(tamperedBundle(seeded, "records", "metadata", metadata), { allowFingerprintMismatch: true, actor: ADMIN })).map(([label, call]): Probe => [`bundle.records[0].${label.replace(/^record\./, "")}`, call]),
    // Round 3: an honest bundle, the actor not a primitive: refused before anything, the refusal's entry included.
    ["options.actor.agentId", (s, bad, seeded) => s["restoreSnapshot"]!(seeded.bundle, { allowFingerprintMismatch: true, actor: BAD_AGENT(bad) })],
    ["options.actor.userId (replaceOperations)", (s, bad, seeded) => s["restoreSnapshot"]!(seeded.bundle, { allowFingerprintMismatch: true, replaceOperations: true, actor: BAD_USER(bad) })]
  ],
  importPortableState: [
    ["state.records[0].orgId", (s, bad) => s["importPortableState"]!({ records: [{ ...exact({ recordId: "mem-new" } as Seeded), orgId: bad("acme") }], blocks: [], links: [], operations: [] })],
    ["state.blocks[0].ownerId", (s, bad) => s["importPortableState"]!({ records: [], blocks: [{ id: "blk-new", label: "b", content: "x", scope: "user", ownerId: bad("ada"), agentIds: [], tags: [], readOnly: false, version: 1, createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" }], links: [], operations: [] })],
    ["state.links[0].sourceId", (s, bad, seeded) => s["importPortableState"]!({ records: [], blocks: [], links: [{ id: "lnk-new", sourceId: bad(seeded.recordId), targetId: seeded.blockId, kind: "supports", weight: 0.5, createdAt: "2026-10-01T00:00:00.000Z" }], operations: [] })],
    ["state.operations[0].memoryId", (s, bad, seeded) => s["importPortableState"]!({ records: [], blocks: [], links: [], operations: [{ id: "op-new", kind: "record.put", createdAt: "2026-10-01T00:00:00.000Z", memoryId: bad(seeded.recordId) }] })],
    // S4c polish: an imported record's metadata ids.
    ...metadataProbes((s, metadata) => s["importPortableState"]!({ records: [{ ...exact({ recordId: "mem-new" } as Seeded), metadata }], blocks: [], links: [], operations: [] })).map(([label, call]): Probe => [`state.records[0].${label.replace(/^record\./, "")}`, call])
  ],
  applyTemporalEnvelope: [
    ["id", (s, bad, seeded) => s["applyTemporalEnvelope"]!(bad(seeded.recordId), envelope())],
    ["envelope.supersedes", (s, bad, seeded) => s["applyTemporalEnvelope"]!(seeded.recordId, { ...envelope(), supersedes: bad("mem-other") })],
    ["envelope.openDecisionId", (s, bad, seeded) => s["applyTemporalEnvelope"]!(seeded.recordId, { ...envelope(), openDecisionId: bad("dec-1") })],
    ["opts.actor.agentId", (s, bad, seeded) => s["applyTemporalEnvelope"]!(seeded.recordId, envelope(), { actor: BAD_AGENT(bad) })]
  ],
  applyConsolidationWrite: [
    ["record.orgId", (s, bad, seeded) => s["applyConsolidationWrite"]!({ ...note({ orgId: bad("acme") }), id: seeded.recordId })],
    ["record.id", (s, bad, seeded) => s["applyConsolidationWrite"]!({ ...note(), id: bad(seeded.recordId) })],
    ["opts.actor.userId", (s, bad, seeded) => s["applyConsolidationWrite"]!({ ...note(), id: seeded.recordId }, { actor: BAD_USER(bad) })],
    ...metadataProbes((s, metadata, seeded) => s["applyConsolidationWrite"]!({ ...note({ metadata }), id: seeded.recordId }))
  ],
  redactMemoryOperations: [["memoryId", (s, bad, seeded) => s["redactMemoryOperations"]!(bad(seeded.recordId))]],
  eraseBlock: [["id", (s, bad, seeded) => s["eraseBlock"]!(bad(seeded.blockId))]],
  isDurable: [["id", (s, bad, seeded) => s["isDurable"]!(bad(seeded.recordId))]],
  recordErasedIds: [["ids[0]", (s, bad, seeded) => s["recordErasedIds"]!([bad(seeded.recordId)])]],
  forgetErasedIds: [["ids[0]", (s, bad, seeded) => s["forgetErasedIds"]!([bad(seeded.recordId)])]],
  vectorSearch: [
    ["request.recordIds[0]", (s, bad, seeded) => s["vectorSearch"]!({ text: "refunds", recordIds: [bad(seeded.recordId)], scopes: ["user"] })],
    ["request.scopes[0]", (s, bad, seeded) => s["vectorSearch"]!({ text: "refunds", recordIds: [seeded.recordId], scopes: [bad("user")] })]
  ],
  rewriteHeldTenantIds: [
    ["id", (s, bad, seeded) => s["rewriteHeldTenantIds"]!(bad(seeded.recordId), { orgId: "acme" }, { actor: ADMIN })],
    ["targets.orgId", (s, bad, seeded) => s["rewriteHeldTenantIds"]!(seeded.recordId, { orgId: bad("acme") }, { actor: ADMIN })],
    ["options.actor.agentId", (s, bad, seeded) => s["rewriteHeldTenantIds"]!(seeded.recordId, { orgId: "acme" }, { actor: BAD_AGENT(bad) })]
  ]
};

/** Whether a refused call writes its one audit entry: a restore refused for its bundle (the earlier S4c ruling); never for its actor. */
const writesRefusalEntry = (method: string, label: string): boolean => method === "restoreSnapshot" && label.startsWith("bundle.");

/** Public methods with parameters that take no scope, tenant id, `agentIds` entry or record, block or link id. */
const TAKES_NO_CALLER_ID: Readonly<Record<string, string>> = {};

/** Public methods with no parameters, so nothing a caller passes reaches a comparison. */
const NO_PARAMETERS: Readonly<Record<string, string>> = {
  describe: "reports the store's id, name and capabilities",
  listLinks: "every link, no filter",
  refreshRetrievalIndex: "re-embeds the records the store holds",
  lastRecallPool: "how many records the last search admitted and scored; counts only, no record or id",
  loadReport: "what the last read of the file left out",
  erasedIds: "the store's own tombstone list, no filter",
  exportEncryptionKey: "the store's own data key, for backup",
  close: "closes the driver's connection",
  indexVectors: "embeds the records the store holds",
  physicalErasureResidual: "a capability flag",
  dropGraph: "a test fixture's teardown of the store's own graph",
  dropPrefix: "a test fixture's teardown of the store's own prefix",
  dropTables: "a test fixture's teardown of the store's own tables",
  dropCollections: "a test fixture's teardown of the store's own collections",
  // The read-only bundle store declares its writes with no parameters: each throws "read-only" for every call.
  put: "the read-only bundle store's put: throws read-only",
  delete: "the read-only bundle store's delete: throws read-only",
  createBlock: "read-only",
  updateBlock: "read-only",
  attachBlock: "read-only",
  detachBlock: "read-only",
  createLink: "read-only",
  deleteLink: "read-only",
  restoreSnapshot: "read-only"
};

// ---------------------------------------------------------------------------------------------------------------------------
// 1. The source census.
// ---------------------------------------------------------------------------------------------------------------------------

interface CensusMethod {
  readonly owner: string;
  readonly name: string;
  readonly parameters: readonly string[];
  /** Each parameter's declared type, as written (round 3: the actor census reads it). */
  readonly types?: readonly string[];
}

/** The public methods of every class in `file` that implements `MemoryStore` or `MemoryConnector`, by class. */
function storeClassMethods(file: string): Map<string, CensusMethod[]> {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const found = new Map<string, CensusMethod[]>();
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name !== undefined) {
      const implemented = (node.heritageClauses ?? []).flatMap((clause) => clause.types.map((type) => type.expression.getText(source)));
      if (implemented.some((name) => name === "MemoryStore" || name === "MemoryConnector")) {
        const methods: CensusMethod[] = [];
        for (const member of node.members) {
          if (!ts.isMethodDeclaration(member) || member.name === undefined) continue;
          const modifiers = ts.getModifiers(member) ?? [];
          if (modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword || modifier.kind === ts.SyntaxKind.StaticKeyword)) continue;
          methods.push({ owner: node.name.text, name: member.name.getText(source), parameters: member.parameters.map((parameter) => parameter.name.getText(source)), types: member.parameters.map((parameter) => parameter.type?.getText(source) ?? "") });
        }
        found.set(node.name.text, methods);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The tenant view's methods: the `view` object literal's, and the capabilities it copies from the store (`extra["..."] =`). */
function viewMethods(): CensusMethod[] {
  const file = path.join(SRC, "memory-tenant-scoped-store.ts");
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const methods: CensusMethod[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "view" && node.initializer !== undefined && ts.isObjectLiteralExpression(node.initializer)) {
      for (const property of node.initializer.properties) {
        if (ts.isMethodDeclaration(property)) methods.push({ owner: "view", name: property.name.getText(source), parameters: property.parameters.map((parameter) => parameter.name.getText(source)), types: property.parameters.map((parameter) => parameter.type?.getText(source) ?? "") });
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isElementAccessExpression(node.left) && node.left.expression.getText(source) === "extra") {
      const name = node.left.argumentExpression.getText(source).replace(/^["']|["']$/g, "");
      const parameters = ts.isArrowFunction(node.right) || ts.isFunctionExpression(node.right) ? node.right.parameters.map((parameter) => parameter.name.getText(source)) : [];
      methods.push({ owner: "view", name, parameters });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return methods;
}

const STORE_FILES = [
  path.join(SRC, "stores", "memory.ts"),
  ...readdirSync(path.join(SRC, "backends"))
    .filter((name) => name.startsWith("memory-") && name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => path.join(SRC, "backends", name))
];
const CLASSES = new Map(STORE_FILES.flatMap((file) => [...storeClassMethods(file)]));
const CENSUS: CensusMethod[] = [...[...CLASSES.values()].flat(), ...viewMethods()];

describe("the source census: every public method of every shipped store is classified", () => {
  it("finds the stores: in-memory, file, the bundle store, the 28 drivers (OpenSearch delegating), and the view", () => {
    expect([...CLASSES.keys()].sort()).toContain("InMemoryMemoryStore");
    expect(CLASSES.has("FileMemoryStore") && CLASSES.has("MemorySnapshotBundleStore") && CLASSES.has("SqliteVectorMemoryStore")).toBe(true);
    expect(CLASSES.size).toBe(31); // 3 in stores/memory.ts + 28 driver classes
    expect(viewMethods().map((method) => method.name).sort()).toEqual(["delete", "list", "physicalErasureResidual", "put", "redactMemoryOperations", "search"]);
  });

  it("a method that takes a parameter is probed (PROBES) or named as taking no such value; one with none is in NO_PARAMETERS", () => {
    const unclassified = CENSUS.filter((method) =>
      method.parameters.length > 0 ? PROBES[method.name] === undefined && TAKES_NO_CALLER_ID[method.name] === undefined : NO_PARAMETERS[method.name] === undefined
    ).map((method) => `${method.owner}.${method.name}(${method.parameters.join(", ")})`);
    expect(unclassified).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// 4. The actor positions: every method that takes an actor (a parameter named `actor`, or options whose type carries one).
// ---------------------------------------------------------------------------------------------------------------------------

/** The option types that carry the operation actor a logged write records. */
const ACTOR_OPTION_TYPES = /\b(MemoryStoreMutationOptions|MemoryDeleteOptions|FileMemoryStoreWriteOptions|MemorySnapshotRestoreOptions|MemoryHeldTenantIdRewriteOptions)\b/;
/** The actor position of each method that takes one, as `owner.method(parameter)`. */
function actorPositions(methods: readonly CensusMethod[]): string[] {
  return methods.flatMap((method) =>
    method.parameters.flatMap((parameter, at) => (parameter === "actor" || ACTOR_OPTION_TYPES.test(method.types?.[at] ?? "") ? [`${method.owner}.${method.name}(${parameter})`] : []))
  );
}

describe("the actor census (round 3): every method that takes an operation actor has an actor probe", () => {
  it("finds the actor positions: each logged write of the in-memory and file stores, every driver's put and delete, the view's", () => {
    const positions = actorPositions(CENSUS);
    for (const expected of ["InMemoryMemoryStore.put(opts)", "InMemoryMemoryStore.update(opts)", "FileMemoryStore.update(opts)", "InMemoryMemoryStore.detachBlock(actor)", "FileMemoryStore.restoreSnapshot(options)", "FileMemoryStore.rewriteHeldTenantIds(options)", "PgVectorMemoryStore.put(_opts)", "PgVectorMemoryStore.delete(opts)", "view.put(opts)", "view.delete(opts)"]) {
      expect(positions, expected).toContain(expected);
    }
    // The check's own compiler census (S4c repair-2 check, scripts/census.mjs) flagged these methods' actor positions.
    expect(new Set(positions.map((position) => position.replace(/^[^.]+\.|\(.*$/g, "")))).toEqual(new Set(["put", "update", "delete", "applyTemporalEnvelope", "applyConsolidationWrite", "createBlock", "updateBlock", "attachBlock", "detachBlock", "createLink", "deleteLink", "restoreSnapshot", "rewriteHeldTenantIds"]));
  });

  it("each actor position's method has an actor probe", () => {
    const unprobed = actorPositions(CENSUS).filter((position) => {
      const method = position.replace(/^[^.]+\.|\(.*$/g, "");
      return !(PROBES[method] ?? []).some(([label]) => /(^|\.)actor\.(agentId|userId)/.test(label));
    });
    expect(unprobed).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// 5. The metadata id positions: every key memory code reads off a `metadata` object is an id position or named as none.
// ---------------------------------------------------------------------------------------------------------------------------

/** The keys whose id positions METADATA_ID_POSITIONS (or a link's, `alsoRejectedRecordId`) probes; a container key names its fields. */
const METADATA_ID_KEYS: ReadonlySet<string> = new Set(["supersedes", "supersededBy", "omegaTemporal", "provenance", "contradicts_peer_id", "migratedRecordId", "migratedFromScope", "evalItemId", "toolCallId", "institutional", "alsoRejectedRecordId",
  "source", "fact", // Provenance containers, including session/participant and record-reference positions above.
  "sourceRecordIds", "sourceSpans", // Primitive record list versus span objects containing recordId.
  "validity", // Source-reported state container: fact.validity.supersededBy is a record id, not a timestamp/comparison key.
  "sessionId" // An owner-bound automatic write's session id, keyed by the bounded session index.
]);
/** Every other key memory code reads off a `metadata` object, with what it holds: no record, block, link, agent, session or scope id. */
const METADATA_NOT_ID: Readonly<Record<string, string>> = {
  tombstone: "a boolean flag on a tombstone's own audit entry, not an identity",
  tombstoneAuditMark: "the key of an earlier release's tombstone mark, which an import removes from the entries it brings; no code compares it, and it is not an identity",
  allTenants: "the audit flag of an administrator's delete, written by the store from a call the gate read; not an identity",
  deletedCount: "a count in an audit entry, not an identity",
  op: "the name of a repair entry's operation (`parked_copy_repair`) that the store writes itself; it is compared with a literal and is not an identity",
  reason: "the reason (`live_wins` or `erased`) of a repair entry that the store writes itself; it is compared with a literal and is not an identity",
  idHashes: "the keyed hashes of a repair entry, compared with the store's own hash of one id; the entry holds no id",
  identity: "the filter's string ids in an audit entry the store wrote from a call the gate checked; they are compared with nothing here",
  pinned: "a boolean flag that exempts a record from decay eviction, not an identity",
  version: "a conversation raw/fact schema version, not an identity",
  canonicalKey: "a serialized canonical fact comparison key, not a store record or tenant id",
  sourceTurnIds: "source-document-local turn labels, not memory record, block, link or tenant ids",
  phrase: "the source's relative-date phrase, not an identity",
  afterSha256: "an operation log entry's content fingerprint, written by the store itself",
  beforeSha256: "an operation log entry's content fingerprint, written by the store itself",
  erasedRecordIds: "an operation log entry's erasure list, written by the store itself (redactMemoryOperations)",
  code: "a Bolt protocol failure's code (the Neo4j and Memgraph wire client), not memory metadata",
  message: "a Bolt protocol failure's message, not memory metadata",
  conflictResolution: "a link's resolution object; only its resolvedAt time is read",
  resolvedAt: "a link's resolution time",
  consolidatedFrom: "an event's lineage in the event-log subsystem (mgmt/), outside the record store",
  contentKey: "a content fingerprint (a hash of the text), compared as text: not an id",
  contradicts: "a boolean flag",
  duplicate: "a consolidation action's boolean",
  expired: "a consolidation action's boolean",
  embedder_id: "a driver payload's embedder name, written by the driver itself",
  entities: "entity names, matched as recall text (jsonStringArray keeps strings only)",
  entityRefs: "entity names, matched as recall text (jsonStringArray keeps strings only)",
  escalated: "a contradiction link's boolean",
  exact: "a driver payload's JSON vector text, written by the driver itself",
  expiresAt: "a time",
  gist: "summary text",
  id: "a driver payload's own copy of the record id, written by the driver from the checked record",
  record: "a driver payload's JSON record text, written by the driver from the checked record",
  seq: "a driver payload's sequence number",
  "[key]": "a fake service's or a sensitivity check's own key (benchmarkPrivate, secret and the like: booleans)",
  ingest: "an ingest provenance object (document title, unit, time); no id the store acts on",
  invalidAt: "a contradiction link's time",
  validFrom: "a contradiction link's time",
  memoryConsolidation: "a consolidation history object, written by the store itself",
  memoryGuard: "a write guard's findings, read for its contentKey (a fingerprint)",
  migratedAt: "a time",
  migratedFromImportance: "a number",
  ok: "a boolean",
  omegaQuarantine: "a quarantine verdict; only its boolean quarantined is read",
  omegaRetentionClass: "a retention class name",
  omegaUsage: "usage counters",
  operationalLessonFingerprint: "a content fingerprint",
  operationalLessonOccurrences: "a count",
  operationalLessonProtocol: "a protocol name",
  polarity: "a word (failure or success)",
  promoteAs: "a kind name (semantic or procedural)",
  protocol: "a protocol name",
  readOnly: "a block's boolean",
  redacted: "an operation log entry's boolean",
  metadataSha256: "a digest of removed audit metadata, never an actionable id",
  actorAgentIdSha256: "a digest of a scrubbed audit actor id, never an actionable agent id",
  actorUserIdSha256: "a digest of a scrubbed audit actor id, never an actionable user id",
  payloadSha256: "a digest of scrubbed audit extension fields, never an actionable id",
  keyedDigests: "a keyed tag the store writes on a redaction stub whose digests are keyed, never an actionable id",
  restoreRefused: "a refused restore's entry metadata, written by the store itself",
  tenantIdRepair: "a repair's entry metadata, written by the store itself",
  scheduleId: "a consolidation receipt's schedule id (governance receipts), not a record, block, link or tenant id",
  toolName: "a tool's name",
  via: "a word naming the surface that wrote the record",
  resolution: "a contradiction link's resolution word (escalate and the like)",
  category: "an eval dataset item's category (eval/dataset-locomo.ts), not memory metadata",
  url: "import.meta.url, not memory metadata",
  runId: "the id of the run that wrote a chat turn or task episode; automatic-records.ts only tests that it is a string, and looks nothing up by it",
  omegaAutomaticWrite: "the automatic-write mark: `true` on the automatic conversation records Core writes for a named owner; compared with `true` only, it holds no identity",
  turnRole: "the conversational turn role string ('user' | 'assistant' | 'system') on conversation records; holds no tenant or record identity",
  _reconciliation: "a dreaming reconciliation summary envelope; sourceIds is checked only against already-listed in-scope record ids to keep cited records from pruning, never passed to an unchecked store lookup or mutation",
  subjectKey: "a topic/subject grouping label used by dreaming fact-contradiction detection; holds no tenant or record identity",
  subject: "a local detectedPairMeta map's human-readable contradiction topic in dreaming/engine.ts, not memory record metadata",
  winnerId: "a local detectedPairMeta map's id of the newer record of an explicit supersession in dreaming/engine.ts, taken from the tenant's already-listed records and looked up only in the dream's own workingRecords map; not memory record metadata",
  loserId: "a local detectedPairMeta map's id of the older record of an explicit supersession in dreaming/engine.ts, taken from the tenant's already-listed records and looked up only in the dream's own workingRecords map; not memory record metadata",
  explicitSupersession: "a local detectedPairMeta map's boolean in dreaming/engine.ts: the newer record explicitly supersedes the older one; not memory record metadata",
  format: "an artifact vault read result's image format name (readRes.meta.format in multimodal visual reranker/supersession), not memory record metadata",
  mediaType: "an artifact vault read result's MIME type (readRes.meta.mediaType in multimodal visual reranker/supersession), not memory record metadata",
  tenantKey: "the tenant a media artifact belongs to (MediaArtifactMeta in multimodal/vault.ts), compared with the caller's own tenant so that another tenant's artifact is refused; not memory record metadata",
  trajectEpisode: "a trajectory episode summary envelope (reward and step pointers) in traject-memory-bridge.ts; holds no store record or tenant identity",
  sessionDigest: "a session digest container; memory code only tests that it is present (the bounded digest index). Core reads its sentences' source record ids and looks them up through findLive's ids, which take each id through the one boundary",
  contact_info: "Astra DB /metadata HTTPS response field in memory-cassandra-client.ts (SNI proxy address and contact points); not memory record metadata"
};

/** Every key memory code (non-test sources of this package) reads off something named `metadata` or `meta`, by key. */
function metadataKeysRead(): Map<string, string[]> {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(at);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts")) files.push(at);
    }
  };
  walk(SRC);
  const sources = files.map((file) => ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true));
  const constants = new Map<string, string>();
  for (const source of sources) {
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
        const value = ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer;
        if (ts.isStringLiteral(value)) constants.set(node.name.text, value.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const keys = new Map<string, string[]>();
  const isMetadata = (expression: ts.Expression): boolean => /(^|\.)(metadata|meta)$/.test(expression.getText().replace(/[?!]/g, ""));
  for (const source of sources) {
    const visit = (node: ts.Node): void => {
      let key: string | undefined;
      if (ts.isPropertyAccessExpression(node) && isMetadata(node.expression)) key = node.name.text;
      if (ts.isElementAccessExpression(node) && isMetadata(node.expression)) {
        const argument = node.argumentExpression;
        key = ts.isStringLiteral(argument) ? argument.text : ts.isIdentifier(argument) ? (constants.get(argument.text) ?? `[${argument.text}]`) : `[${argument.getText(source)}]`;
      }
      // P-POLL B2 reads a metadata key as `ownField(metadata, "key")` / `declaredField(metadata, "key")` (port round 4b).
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^(ownField|declaredField)$/.test(node.expression.text) && node.arguments.length >= 2 && isMetadata(node.arguments[0]!) && ts.isStringLiteral(node.arguments[1]!)) key = (node.arguments[1] as ts.StringLiteral).text;
      if (key !== undefined) keys.set(key, [...(keys.get(key) ?? []), `${path.relative(SRC, source.fileName)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`]);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return keys;
}

describe("the metadata census (round 3): every metadata key memory code reads is an id position, or named as holding none", () => {
  it("every key read is classified", () => {
    const keys = metadataKeysRead();
    expect(keys.has("supersedes") && keys.has("provenance") && keys.has("migratedRecordId"), "the scan finds the readers").toBe(true);
    const unclassified = [...keys].filter(([key]) => !METADATA_ID_KEYS.has(key) && METADATA_NOT_ID[key] === undefined).map(([key, where]) => `${key} (${where.slice(0, 3).join(", ")})`);
    expect(unclassified).toEqual([]);
    // It parses every source file of the package. On a shared CI runner that takes longer than the default 5 s
    // (main fcd7bef70, run 48538435285: "Test timed out in 5000ms" while every key was classified), so it gets the
    // whole-package scan budget benchmark-name-lint.test.ts uses.
  }, 60_000);

  it("the store layer checks exactly these record positions, and a link's alsoRejectedRecordId", () => {
    const shipped = (memory as unknown as { MEMORY_RECORD_METADATA_ID_POSITIONS?: ReadonlyArray<{ path: readonly string[]; list?: boolean }> }).MEMORY_RECORD_METADATA_ID_POSITIONS;
    expect(shipped?.map((position) => ({ path: [...position.path], ...(position.list === true ? { list: true } : {}) }))).toEqual(METADATA_ID_POSITIONS.map((position) => ({ path: [...position.path], ...(position.list === true ? { list: true } : {}) })));
    const links = (memory as unknown as { MEMORY_LINK_METADATA_ID_POSITIONS?: ReadonlyArray<{ path: readonly string[] }> }).MEMORY_LINK_METADATA_ID_POSITIONS;
    expect(links?.map((position) => position.path.join("."))).toEqual(["alsoRejectedRecordId"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// 2. The behavioural census.
// ---------------------------------------------------------------------------------------------------------------------------

/** What a store holds, for a before/after comparison: its records, blocks (versions included), links and operation log. */
async function state(store: AnyStore): Promise<string> {
  const read = async (name: string, ...args: unknown[]) => (typeof store[name] === "function" ? await store[name]!(...args) : null);
  return JSON.stringify({
    records: await read("list", undefined, { allTenants: true }),
    blocks: await read("listBlocks"),
    links: await read("listLinks"),
    operations: await read("listOperations")
  }, (_key, value: unknown) => (typeof value === "bigint" ? `<bigint ${value}>` : typeof value === "symbol" ? `<${String(value)}>` : value)); // polish: a tree that wrongly logs a bigint or symbol actor is shown, not thrown on
}

/** Seed a connector: a record, a block attached to a1 and a2, and a link between them. */
async function seed(store: AnyStore): Promise<Seeded> {
  const record = (await store["put"]!(note(), { actor: ADMIN })) as MemoryRecord;
  const block = (await store["createBlock"]!({ label: "core", content: "ada's block", scope: "user", ownerId: "ada", workspaceId: "w1", agentIds: ["a1", "a2"] })) as { id: string };
  const link = (await store["createLink"]!({ sourceId: record.id, targetId: block.id, kind: "supports" })) as { id: string };
  const bundle = (await store["exportSnapshot"]!({})) as Record<string, unknown[]>;
  return { recordId: record.id, blockId: block.id, linkId: link.id, bundle };
}

async function caught(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** How many times a probe read the store's state, while `on`: a map's or a list's methods, a file store's load, a database's statements. */
interface Reads {
  count: number;
  on: boolean;
}
/** Count reads of `owner[key]` (a Map or an array the store keeps) while `reads.on`. */
function countMapReads(owner: Record<string, unknown>, keys: readonly string[], reads: Reads): void {
  for (const key of keys) {
    const target = owner[key] as object;
    owner[key] = new Proxy(target, {
      get(held, property) {
        const value: unknown = Reflect.get(held, property, held);
        if (typeof value !== "function") return value;
        if (reads.on && property !== "constructor") reads.count += 1;
        return (value as (...a: unknown[]) => unknown).bind(held);
      }
    });
  }
}
/** Count calls of the methods `names` on `owner` (a file store's private load and flush; a database's prepare and exec). */
function countCalls(owner: Record<string, unknown>, names: readonly string[], reads: Reads): void {
  for (const name of names) {
    const original = owner[name] as (...a: unknown[]) => unknown;
    owner[name] = function (this: unknown, ...args: unknown[]) {
      if (reads.on) reads.count += 1;
      return original.apply(this, args);
    };
  }
}

/**
 * Run every probe of every method `methods` names on `store`; return the failures (an empty list passes). With `reads`, a
 * refusal must also come before the store reads anything (a refused restore writes its entry, so it is not counted).
 */
async function probeAll(store: AnyStore, methods: readonly string[], seeded: Seeded, after: () => Promise<string>, before: string, file?: { path: string; bytes: string }, skip: ReadonlySet<string> = new Set(), reads?: Reads): Promise<string[]> {
  const failures: string[] = [];
  for (const method of methods) {
    for (const [label, call] of PROBES[method] ?? []) {
      if (skip.has(`${method} ${label}`)) continue;
      for (const [valueLabel, bad] of valuesFor(label)) {
        const where = `${method} ${label} = ${valueLabel}`;
        if (reads !== undefined) {
          reads.count = 0;
          reads.on = true;
        }
        const error = await caught(() => call(store, bad, seeded));
        if (reads !== undefined) reads.on = false;
        if (!isBoundaryRefusal(error)) {
          failures.push(`${where}: ${error === undefined ? "answered without throwing" : `${(error as Error).name}: ${(error as Error).message}`}`);
          continue;
        }
        if (reads !== undefined && reads.count > 0 && !writesRefusalEntry(method, label)) failures.push(`${where}: refused only after the store was read (${reads.count} reads)`);
        const now = await after();
        if (writesRefusalEntry(method, label)) {
          const [was, is] = [JSON.parse(before), JSON.parse(now)] as [RestoreState, RestoreState];
          const added = is.operations.slice(was.operations.length);
          const sameElse = JSON.stringify({ ...JSON.parse(now), operations: is.operations.slice(0, was.operations.length) }) === before;
          if (!sameElse || added.length !== 1 || added[0]!.kind !== "snapshot.restore" || added[0]!.metadata?.["restoreRefused"] === undefined) failures.push(`${where}: a refused restore changed the store, or did not log exactly its one refusal entry`);
          before = now; // that one entry is the restore's audit; the next probe compares against it
        } else if (now !== before) {
          failures.push(`${where}: the store changed (a record, a block's version, a link or a log entry)`);
          before = now;
        }
        if (file !== undefined && !writesRefusalEntry(method, label)) {
          const bytes = await readFile(file.path, "utf8").catch(() => "");
          if (bytes !== file.bytes) failures.push(`${where}: the file changed`);
          file.bytes = bytes;
        } else if (file !== undefined) {
          file.bytes = await readFile(file.path, "utf8").catch(() => "");
        }
      }
    }
  }
  return failures;
}

const methodsOf = (owner: string): string[] => (CLASSES.get(owner) ?? []).filter((method) => method.parameters.length > 0).map((method) => method.name);

describe.each(MODES)("%s: the in-memory, file and SQLite-vector stores refuse every probe, and change nothing", (mode: Mode) => {
  it("InMemoryMemoryStore", async () => {
    const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode }) as unknown as AnyStore;
    const seeded = await seed(store);
    const reads: Reads = { count: 0, on: false };
    countMapReads(store as unknown as Record<string, unknown>, ["records", "blocks", "links", "operations"], reads);
    expect(await probeAll(store, methodsOf("InMemoryMemoryStore"), seeded, () => state(store), await state(store), undefined, undefined, reads)).toEqual([]);
  }, 60_000);

  it("FileMemoryStore (and its file's bytes)", async () => {
    const file = path.join(await scratchDir(), "memory.json");
    const store = new FileMemoryStore(file, { ...NO_LEGS, tenancy: mode }) as unknown as AnyStore;
    const seeded = await seed(store);
    const bytes = { path: file, bytes: await readFile(file, "utf8") };
    const reads: Reads = { count: 0, on: false };
    countCalls(store as unknown as Record<string, unknown>, ["load", "flush"], reads);
    expect(await probeAll(store, methodsOf("FileMemoryStore"), seeded, () => state(store), await state(store), bytes, undefined, reads)).toEqual([]);
    expect(await state(new FileMemoryStore(file, { ...NO_LEGS, tenancy: mode }) as unknown as AnyStore)).toBe(await state(store));
  }, 60_000); // a tree whose store writes what it should refuse flushes on each probe (the red run): an assertion, not a timeout

  it("SqliteVectorMemoryStore (a driver with real storage)", async () => {
    const store = (await SqliteVectorMemoryStore.open(path.join(await scratchDir(), "memory.db"), { ...NO_LEGS, tenancy: mode })) as unknown as AnyStore;
    const record = (await store["put"]!(note())) as MemoryRecord;
    const seeded = { recordId: record.id, blockId: "blk-none", linkId: "lnk-none" };
    const reads: Reads = { count: 0, on: false };
    countCalls((store as unknown as { db: Record<string, unknown> }).db, ["prepare", "exec"], reads);
    expect(await probeAll(store, methodsOf("SqliteVectorMemoryStore"), seeded, () => state(store), await state(store), undefined, undefined, reads)).toEqual([]);
    await store["close"]!();
  }, 60_000);

  it("MemorySnapshotBundleStore (read-only): every read refuses; every write throws read-only", async () => {
    const source = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
    const seeded = await seed(source as unknown as AnyStore);
    const store = new MemorySnapshotBundleStore(await source.exportSnapshot()) as unknown as AnyStore;
    const reads: Reads = { count: 0, on: false };
    countMapReads(store as unknown as Record<string, unknown>, ["records", "blocks", "links", "operations"], reads);
    expect(await probeAll(store, methodsOf("MemorySnapshotBundleStore"), seeded, () => state(store), await state(store), undefined, undefined, reads)).toEqual([]);
    for (const write of ["put", "delete", "createBlock", "updateBlock", "attachBlock", "detachBlock", "createLink", "deleteLink", "restoreSnapshot"]) {
      expect(await caught(() => store[write]!(new String("x"), new String("y"))), write).toMatchObject({ message: `Memory snapshot bundle store is read-only: ${write}` });
    }
  });

  it("the tenant view over the in-memory store", async () => {
    const inner = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
    const seeded = await seed(inner as unknown as AnyStore);
    const view = createTenantScopedMemoryStore(inner, ADA) as unknown as AnyStore;
    const methods = viewMethods().filter((method) => method.parameters.length > 0).map((method) => method.name);
    // The view takes no tenant ids from a call: it replaces a query's and an identity option's with its own (its own ids pass the
    // boundary on every call: memory-filter-scope-primitive-tenancy.test.ts), so those two probes reach no comparison here.
    // A view also refuses allTenants itself (MemoryScopeError: a view acts for one tenant) before it reads anything, so the
    // administrator's delete probe stops there; its actor probe with an identity is probed.
    const replaced = new Set(["search query.ownerId", "list identity.ownerId", "delete identity.ownerId", "delete opts.actor.userId (the administrator's delete)"]);
    const reads: Reads = { count: 0, on: false };
    countMapReads(inner as unknown as Record<string, unknown>, ["records", "blocks", "links", "operations"], reads);
    // Round 3: the view refuses before it calls its store at all (its own boundary, not only the store's): each call counts.
    countCalls(inner as unknown as Record<string, unknown>, ["put", "delete", "list", "search", "redactMemoryOperations"], reads);
    expect(await probeAll(view, methods, seeded, () => state(inner as unknown as AnyStore), await state(inner as unknown as AnyStore), undefined, replaced, reads)).toEqual([]);
  });
});

/** A driver's service: any use is counted and throws, so a call that reaches it is seen. */
function service(): { readonly handle: never; readonly uses: { count: number } } {
  const uses = { count: 0 };
  const reached = (): never => {
    uses.count += 1;
    throw new Error("service reached");
  };
  const target: () => void = function stub() {};
  const handle = new Proxy(target, { get: (_t, key) => (key === "then" ? undefined : reached), apply: reached, construct: reached }) as never;
  return { handle, uses };
}
type Build = (options: MemoryStoreEmbeddingOptions, s: ReturnType<typeof service>) => MemoryStore;
const make = (driver: unknown, ...before: unknown[]) => (o: MemoryStoreEmbeddingOptions, s: ReturnType<typeof service>, ...after: unknown[]) =>
  new (driver as new (...a: unknown[]) => MemoryStore)(...before, s.handle, o, ...after);
/** Each driver class, its census name and a build over a counted service. */
const DRIVERS: ReadonlyArray<readonly [string, Build]> = [
  ["AzureAISearchMemoryStore", make(AzureAISearchMemoryStore)],
  ["CassandraMemoryStore", make(CassandraMemoryStore)],
  ["ChromaMemoryStore", make(ChromaMemoryStore)],
  ["DatabricksVectorSearchMemoryStore", make(DatabricksVectorSearchMemoryStore)],
  ["ElasticMemoryStore", make(ElasticMemoryStore)],
  ["FaissMemoryStore", make(FaissMemoryStore, "/nonexistent/faiss.json")],
  ["FalkorDbMemoryStore", make(FalkorDbMemoryStore)],
  ["KuzuMemoryStore", make(KuzuMemoryStore)],
  ["KuzuLocalMemoryStore", (o, s) => make(KuzuLocalMemoryStore, "/nonexistent/kuzu")(o, s, undefined)],
  ["LanceDbMemoryStore", (o, s) => make(LanceDbMemoryStore)(o, s, false)],
  ["MemgraphMemoryStore", make(MemgraphMemoryStore)],
  ["MilvusMemoryStore", make(MilvusMemoryStore)],
  ["MochowMemoryStore", make(MochowMemoryStore)],
  ["MongoDbMemoryStore", make(MongoDbMemoryStore)],
  ["MySqlMemoryStore", make(MySqlMemoryStore)],
  ["Neo4jMemoryStore", make(Neo4jMemoryStore)],
  ["NeptuneAnalyticsMemoryStore", make(NeptuneAnalyticsMemoryStore)],
  ["NeptuneMemoryStore", make(NeptuneMemoryStore)],
  ["PgVectorMemoryStore", make(PgVectorMemoryStore)],
  ["PineconeMemoryStore", make(PineconeMemoryStore)],
  ["QdrantMemoryStore", make(QdrantMemoryStore)],
  ["RedisMemoryStore", make(RedisMemoryStore)],
  ["S3VectorsMemoryStore", make(S3VectorsMemoryStore)],
  ["SqliteVectorMemoryStore", (o, s) => make(SqliteVectorMemoryStore)(o, s, false)],
  ["TurbopufferMemoryStore", make(TurbopufferMemoryStore)],
  ["UpstashVectorMemoryStore", make(UpstashVectorMemoryStore)],
  ["WeaviateMemoryStore", make(WeaviateMemoryStore)],
  ["OpenSearchMemoryStore", (o, s) => new (OpenSearchMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(make(ElasticMemoryStore)(o, s), "2.19.0")]
];

describe("every driver class is built here", () => {
  it("the 28 driver builds are the census's 28 driver classes", () => {
    const drivers = [...CLASSES.keys()].filter((name) => !["InMemoryMemoryStore", "FileMemoryStore", "MemorySnapshotBundleStore"].includes(name));
    expect(DRIVERS.map(([name]) => name).sort()).toEqual(drivers.sort());
  });
});

describe.each(MODES)("%s: every driver refuses every probe before its service is reached", (mode: Mode) => {
  it.each(DRIVERS)("%s", async (name, build) => {
    const backend = service();
    const store = build({ ...NO_LEGS, tenancy: mode }, backend) as unknown as AnyStore;
    const seeded = { recordId: "mem-1", blockId: "blk-1", linkId: "lnk-1" };
    const failures = await probeAll(store, methodsOf(name), seeded, async () => "unchanged", "unchanged");
    expect(failures).toEqual([]);
    expect(backend.uses.count, "the service was never reached").toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// 3. The exported helpers: every exported function of the store layer that takes, from its caller, a scope, a tenant id, an
// identity, a query, a block, link or filter, a lease review, a vector request, or a record, block or link id. Each one runs
// the boundary (a probe below) or is named in ONLY_HIDE with the reason it needs none: a per-record predicate that only
// hides (every comparison is `===`, so a value that is not a primitive matches nothing), a pure function of held state, or
// one that reaches records only through a store method the census above probes. The docs point a custom store at
// `memoryCallerList` and `memoryCallerQuery` for its list and search, not at the predicates alone.
// ---------------------------------------------------------------------------------------------------------------------------

const HELPER_FILES = [
  "stores/memory.ts",
  "stores/memory-audit-erasure.ts",
  "stores/memory-tenant-gate.ts",
  "stores/memory-tenant-refusals.ts",
  "stores/memory-administrator-records.ts",
  "stores/memory-call-ids.ts",
  "stores/memory-metadata-ids.ts",
  "stores/memory-held-tenant-ids.ts",
  "stores/memory-portable-state.ts",
  "memory-tenant-scoped-store.ts"
];
// Round 3 adds a record (a put's input included), an actor, options that carry one, an envelope, a block, a link, a log entry and
// a conflict review's input, by type, and the parameter names that hold them: the check's census found createMemoryRecord and
// memoryDeleteAuditEntry outside the round-2 list.
const HELPER_TYPES = /MemoryScope\b|MemoryScopeIdentity|MemoryQuery\b|MemoryIdentityOptions|MemoryDeleteOptions|MemoryListOptions|MemoryBlockCreateInput|MemoryBlockUpdateInput|MemoryBlockFilter|MemoryOperationFilter|MemoryLinkCreateInput|SharedMemoryLeaseReviewInput|MemoryVectorSearchRequest|MemoryProjectionOptions|MemoryVersionSnapshotOptions|MemorySnapshotExportOptions|MemorySnapshotBundle\b|MemoryPortableState\b|MemoryConsolidationRecordWrite|MemoryHeldTenantIdTargets|MemoryRecord\b|MemoryOperationActor|MemoryStoreMutationOptions|MemorySnapshotRestoreOptions|MemoryHeldTenantIdRepairOptions|MemoryHeldTenantIdRewriteOptions|BitemporalEnvelope|MemoryDeleteCall\b|MemoryBlock\b|MemoryLink\b|MemoryOperation\b|MemoryConflictReviewInput|MemoryConsolidationApplyOptions|MemoryConsolidationRollbackApplyOptions|MemoryConsolidationCycleOptions/;
const HELPER_NAMES = /^(id|memoryId|blockId|linkId|agentId|scope|identity|ownerId|orgId|workspaceId|sessionId|actor|record|records|input|metadata|envelope)$/;

/** Exported functions of the store layer whose parameters take one of those values (by type, or by name). */
function exportedHelpers(): Array<{ readonly name: string; readonly where: string }> {
  const found: Array<{ name: string; where: string }> = [];
  for (const rel of HELPER_FILES) {
    const file = path.join(SRC, rel);
    if (!existsSync(file)) {
      found.push({ name: `(the module ${rel} is missing)`, where: rel });
      continue;
    }
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    for (const statement of source.statements) {
      if (!ts.isFunctionDeclaration(statement) || statement.name === undefined) continue;
      if (!(ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
      const takes = statement.parameters.some((parameter) => HELPER_NAMES.test(parameter.name.getText(source)) || HELPER_TYPES.test(parameter.type?.getText(source) ?? ""));
      const generic = (statement.typeParameters?.length ?? 0) > 0 && statement.parameters.length > 0;
      if (takes || generic) found.push({ name: statement.name.text, where: `${rel}:${source.getLineAndCharacterOfPosition(statement.getStart(source)).line + 1}` });
    }
  }
  return found;
}

const record0 = { ...note(), id: "mem-1", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" } as unknown as MemoryRecord;
type HelperProbe = (bad: (s: string) => unknown) => unknown;
/** The helpers that run the boundary, each with one call that hands it a value that is not a primitive. */
const HELPER_PROBES: Readonly<Record<string, HelperProbe>> = {
  memoryCallerList: (bad) => memory.memoryCallerList({ identity: { ownerId: bad("ada") as string } }, () => [record0]),
  memoryCallerQuery: (bad) => memory.memoryCallerQuery({ text: "x", scopes: [bad("user")] } as never),
  memoryCallerRecord: (bad) => memory.memoryCallerRecord({ ...note(), orgId: bad("acme") }),
  memoryCallerMayDelete: (bad) => memory.memoryCallerMayDelete(record0, { identity: { ownerId: bad("ada") as string } }),
  memoryCallerMayDeleteId: (bad) => memory.memoryCallerMayDeleteId(bad("mem-1") as string, { identity: ADA }, async () => [record0]),
  memoryAuditedDeleteCall: (bad) => memory.memoryAuditedDeleteCall({ identity: ADA }, "single-org", bad("mem-1")),
  memoryDeleteCallAfterStoreDelete: (bad) => memoryDeleteCallAfterStoreDelete({ identity: ADA }, "single-org", bad("mem-1")),
  memoryRecordsVisibleToCaller: (bad) => memory.memoryRecordsVisibleToCaller([record0], { identity: { ownerId: bad("ada") as string } }),
  filterMemoryRecordsForScopeIdentity: (bad) => memory.filterMemoryRecordsForScopeIdentity([record0], { ownerId: bad("ada") as string }),
  admittedMemoryRecords: (bad) => memory.admittedMemoryRecords([record0], { text: "x", scopes: ["user"], ownerId: bad("ada") } as never),
  searchMemoryRecords: (bad) => memory.searchMemoryRecords([record0], { text: "x", scopes: [bad("user")] } as never),
  searchAdmittedMemory: (bad) => memory.searchAdmittedMemory([record0], [record0], { text: "x", scopes: [bad("user")] } as never, {}),
  createMemoryBlock: (bad) => memory.createMemoryBlock({ label: "c", content: "x", scope: "user", ownerId: bad("ada") as string }),
  updateMemoryBlock: (bad) => memory.updateMemoryBlock(memory.createMemoryBlock({ label: "c", content: "x", scope: "user" }), { agentIds: [bad("a1") as string] }),
  createMemoryLink: (bad) => memory.createMemoryLink({ sourceId: bad("mem-1") as string, targetId: "blk-1", kind: "supports" }),
  evaluateSharedMemoryLease: (bad) => memory.evaluateSharedMemoryLease({ lease: { id: "l", issuer: { id: "a", kind: "agent" }, holder: { id: "b", kind: "agent", agentId: "b" }, refs: [], permissions: ["read"], createdAt: "2026-10-01T00:00:00.000Z" } as never, policy: { deniedRecordIds: [bad("mem-1") as string] } }),
  checkMemoryDurability: (bad) => memory.checkMemoryDurability(new InMemoryMemoryStore(NO_LEGS), bad("mem-1") as string),
  createMemoryProjection: (bad) => memory.createMemoryProjection({ records: [record0], blocks: [], links: [], operations: [], options: { ownerId: bad("ada") as string } }),
  memoryRecordWithConsolidation: (bad) => memory.memoryRecordWithConsolidation(record0, { ...note(), id: "mem-1", orgId: bad("acme") } as never),
  memoryRecordForConsolidationInsert: (bad) => memory.memoryRecordForConsolidationInsert({ ...note(), id: "mem-1", orgId: bad("acme") } as never),
  consolidationPlanMismatches: (bad) => memory.consolidationPlanMismatches(consolidationTargetPlan("archive_record", bad(record0.id) as string), () => record0),
  memoryRestoreBundle: (bad) => memory.memoryRestoreBundle({ records: [{ ...record0, orgId: bad("acme") }] } as never, {}, () => undefined),
  memoryAdministratorRecord: (bad) => memory.memoryAdministratorRecord({ ...record0, orgId: bad("acme") }, "putExact"),
  memoryAdministratorFilter: (bad) => memory.memoryAdministratorFilter({ scope: bad("user") }, "exportSnapshot"),
  memoryCallId: (bad) => memory.memoryCallId(bad("mem-1"), "deleteLink", "link id"),
  verifyMemoryFileAuditErasure: (bad) => verifyMemoryFileAuditErasure(path.join(SRC, "absent-audit-file.json"), bad("mem-1") as string, () => 0),
  memoryAdministratorBlock: (bad) => memory.memoryAdministratorBlock({ ownerId: bad("ada") }, "updateBlock"),
  memoryAdministratorLink: (bad) => memory.memoryAdministratorLink({ sourceId: bad("mem-1") }),
  memoryVectorSearchRequest: (bad) => memory.memoryVectorSearchRequest({ text: "x", recordIds: [bad("mem-1")], scopes: [] }),
  memorySharedLeaseInput: (bad) => memory.memorySharedLeaseInput({ actorAgentId: bad("a1") } as never),
  checkMemoryHeldTenantIdRewrite: (bad) => memory.checkMemoryHeldTenantIdRewrite("mem-1", { orgId: bad("acme") as string }, { actor: ADMIN }),
  memoryHeldTenantIdRewrite: (bad) => memory.memoryHeldTenantIdRewrite(new Map(), bad("mem-1") as string, { orgId: "acme" }, { actor: ADMIN }, () => ({})),
  preparePortableMemoryState: (bad) => portableState.preparePortableMemoryState({ records: [], blocks: [], links: [], operations: [] }, { records: [{ ...record0, orgId: bad("acme") }], blocks: [], links: [], operations: [] } as never),
  createTenantScopedMemoryStore: (bad) => createTenantScopedMemoryStore(new InMemoryMemoryStore(NO_LEGS), { ownerId: bad("ada") as string }).put(note() as never),
  // Round 3: the record createMemoryRecord mints from, the actor, a temporal envelope's ids, metadata ids, and the helpers that
  // were named as needing none but run the boundary themselves.
  createMemoryRecord: (bad) => memory.createMemoryRecord({ ...note(), orgId: bad("acme") } as never),
  memoryRecordInput: (bad) => memory.memoryRecordInput({ ...note(), metadata: { supersedes: [bad("mem-1")] } }),
  memoryOperationActor: (bad) => memory.memoryOperationActor({ agentId: bad("a1") }, "createBlock"),
  memoryActorOptions: (bad) => memory.memoryActorOptions({ actor: { userId: bad("platform-admin") } }, "put"),
  memoryTemporalEnvelopeIds: (bad) => memory.memoryTemporalEnvelopeIds({ supersededBy: bad("mem-1") }, "applyTemporalEnvelope"),
  memoryMetadataIds: (bad) => memory.memoryMetadataIds({ provenance: { writerAgentId: bad("a1") } }, "put"),
  createMemoryConflictReview: (bad) => memory.createMemoryConflictReview({ records: [record0], blocks: [], links: [], options: { ownerId: bad("ada") as string } }),
  repairMemoryHeldTenantIds: (bad) => memory.repairMemoryHeldTenantIds(new InMemoryMemoryStore(NO_LEGS), { actor: { userId: bad("platform-admin") as string } }),
  appendPortableMemoryState: (bad) => portableState.appendPortableMemoryState({ records: new Map(), blocks: new Map(), links: new Map(), operations: [] } as never, { records: [{ ...record0, orgId: bad("acme") }], blocks: [], links: [], operations: [] } as never),
  memoryTenantPrimitive: (bad) => refusals.memoryTenantPrimitive(bad("acme"), "A memory put compares this record's orgId as a string"),
  memoryTenantFilter: (bad) => refusals.memoryTenantFilter(bad("user"), "the list's scope", "list", true),
  memoryTenantFilterIds: (bad) => refusals.memoryTenantFilterIds({ ownerId: bad("ada") }, "list", false),
  requireMemoryTenant: (bad) => refusals.requireMemoryTenant({ ownerId: bad("ada"), orgId: "acme" }, "list"),
  requireMemoryRecordOrganization: (bad) => refusals.requireMemoryRecordOrganization({ ...note(), orgId: bad("acme") }),
  // The consolidation apply and rollback pass their actorId to the store's restore as its actor: checked before the export.
  applyMemoryConsolidationReceipt: (bad) => memory.applyMemoryConsolidationReceipt({ memory: new InMemoryMemoryStore(NO_LEGS), receipt: {}, sourceBundle: {}, actorId: bad("a1") } as never),
  applyMemoryConsolidationRollback: (bad) => memory.applyMemoryConsolidationRollback({ memory: new InMemoryMemoryStore(NO_LEGS), receipt: {}, rollbackBundle: {}, actorId: bad("a1") } as never),
  // The cycle reaches the store through its snapshot export, whose filter passes the boundary (the S4c repair-2 check's census).
  runMemoryConsolidationCycle: (bad) => memory.runMemoryConsolidationCycle({ scheduleId: "nightly", memory: new InMemoryMemoryStore(NO_LEGS), force: true, snapshot: { ownerId: bad("ada") as string } } as never),
  // S4c polish: a governance record's actorId and reviewerId (memory-actor-governance-ids.test.ts probes each builder).
  memoryGovernanceIds: (bad) => callIds.memoryGovernanceIds("createMemoryConsolidationReceipt", { actorId: bad("a1") })
};
/** A held record whose scope or a tenant id is not a primitive (a repair, a report or a plan reads it; nothing refuses it there). */
const held = (bad: (s: string) => unknown) => ({ ...record0, orgId: bad("acme") }) as unknown as MemoryRecord;
/** A bundle of held state, for the pure functions over one. */
const heldBundle = async (bad: (s: string) => unknown) => {
  const store = new InMemoryMemoryStore(NO_LEGS);
  await store.put(note() as never);
  const bundle = await store.exportSnapshot();
  return { ...bundle, records: [...bundle.records, held(bad)] } as never;
};
/** `call(args)` changes nothing it is given (each argument compared before and after, boxed values kept as boxed) and returns. */
async function pure(call: (...args: unknown[]) => unknown, ...args: unknown[]): Promise<boolean> {
  const seen = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => (item instanceof String ? `<boxed ${String(item)}>` : typeof item === "function" ? "<function>" : item));
  const before = args.map(seen);
  await call(...args);
  return args.every((arg, at) => seen(arg) === before[at]);
}
/** `call(args)` keeps nothing: it returns or throws (a check that refuses), and changes nothing it is given. */
async function keepsNothing(call: (...args: unknown[]) => unknown, ...args: unknown[]): Promise<boolean> {
  return pure(async (...given: unknown[]) => {
    try {
      await call(...given);
    } catch {
      // a refusal: nothing kept
    }
  }, ...args);
}
type OnlyHideProbe = (bad: (s: string) => unknown) => boolean | Promise<boolean>;
/**
 * The helpers that take such a value and need no boundary of their own: each with the reason, and a probe that holds when the
 * reason does (a predicate hides what the string would show; a pure function of held state changes nothing it is given and
 * reaches no store; a function that takes a gate-read call refuses a hand-made one).
 */
const ONLY_HIDE: Readonly<Record<string, readonly [reason: string, probe: OnlyHideProbe]>> = {
  memoryCallerQueryTenancy: ["looks up the tenancy a store's search recorded for the very query object its memoryCallerQuery returned; it reads no field of the query, compares no id and keeps nothing, so a value that is not a primitive is not read", (bad) => memoryCallerQueryTenancy({ text: "x", scopes: ["user"], ownerId: bad("ada") } as unknown as Parameters<typeof memoryCallerQueryTenancy>[0]) === undefined
    && memoryCallerQueryTenancy(memory.memoryCallerQuery({ text: "x", scopes: ["user"], ownerId: "ada" }, "single-org")) === "single-org"],
  memoryRecapTenancyOf: ["round 2: the stricter of a tenancy it is given and the one a search recorded for that very query object; it reads no field of the query, compares no id and keeps nothing, so a value that is not a primitive is not read", (bad) => memoryRecapTenancyOf({ text: "x", scopes: ["user"], ownerId: bad("ada") }, "single-org") === "single-org"
    && memoryRecapTenancyOf(memory.memoryCallerQuery({ text: "x", scopes: ["user"], orgId: "acme", ownerId: "ada" }, "multi-tenant"), "single-org") === "multi-tenant"],
  memoryCallerQueryCopy: ["round 2: gives a copy of a checked query the tenancy a search recorded for that query; it reads no field of either object, compares no id and returns the copy it is given", (bad) => { const to = { text: "x", scopes: ["user"], ownerId: bad("ada") }; return memoryCallerQueryCopy({ ownerId: bad("ada") }, to) === to && memoryCallerQueryTenancy(to as unknown as Parameters<typeof memoryCallerQueryTenancy>[0]) === undefined
    && memoryCallerQueryTenancy(memoryCallerQueryCopy(memory.memoryCallerQuery({ text: "x", scopes: ["user"], ownerId: "ada" }, "single-org"), { text: "x", scopes: ["user"] })) === "single-org"; }],
  tombstoneAuditMetadata: ["builds a tombstone's own audit metadata from the call's audit the gate already checked: it keeps only the string ids of the identity filter it is given, so a value that is not a primitive is dropped, and it compares and stores nothing", (bad) => { const out = tombstoneAuditMetadata("mem-1", { metadata: { allTenants: true, deletedCount: 1 } as never }, { ownerId: bad("ada") }); return JSON.stringify(out.identity) === "{}"; }],
  memoryOperationMentionedIds: ["lists which ids of a set a log entry names, by comparing the entry's string fields with that set; a value that is not a string is named by no id, and it changes nothing and reaches no store", (bad) => memoryOperationMentionedIds({ id: "memop-1", memoryId: bad("mem-1") } as never, new Set(["mem-1"])).size === 0],
  memoryCaptureDeleteCall: ["runs the function it is given with a fresh holder for that delete, so the gate holds the call it reads there; it reads no value, no id and no record", (bad) => { const captured = memoryCaptureDeleteCall(undefined, () => bad("mem-1")); return captured.result !== undefined && captured.held.size === 0; }],
  memoryDiscardHeldDeleteCall: ["drops one delete's holder and the calls in it; it reads no record and compares no id", (bad) => { const held = new Map(); memoryDiscardHeldDeleteCall(bad("options"), held); return held.size === 0; }],
  tombstoneAuditEntryFields: ["keeps the audit fields of a log entry the store itself wrote: it copies the actor ids and the identity filter's ids only when each is a string, so a value that is not a primitive is dropped, and it compares and stores nothing", (bad) => { const out = tombstoneAuditEntryFields({ id: "memop-1", kind: "record.delete", createdAt: "2026-03-01T00:00:00.000Z", memoryId: "mem-1", actorUserId: bad("ada"), metadata: { tombstone: true, identity: { ownerId: bad("ada") } } } as unknown as Parameters<typeof tombstoneAuditEntryFields>[0]); return !Object.hasOwn(out, "actorUserId") && JSON.stringify((out.metadata as Record<string, unknown>).identity) === "{}"; }],
  rekeyTombstoneAuditEntryIds: ["gives a fresh id to a log entry whose id is in the store's set of string ids; a value that is not a primitive is in no such set, so it only misses, and nothing is compared with a record", (bad) => { const operation = { id: bad("memop-1") }; rekeyTombstoneAuditEntryIds([operation as unknown as Parameters<typeof rekeyTombstoneAuditEntryIds>[0][number]], new Set(["memop-1"]), () => "memop-fresh"); return operation.id !== "memop-fresh"; }],
  stripTombstoneAuditMarks: ["removes one metadata key from the log entries a portable import brought, which preparePortableMemoryState already passed through the boundary; it reads, compares and keeps no id", (bad) => { const operation = { id: "memop-1", memoryId: bad("m1"), metadata: { tombstoneAuditMark: "mark" } }; stripTombstoneAuditMarks([operation as never]); return !("tombstoneAuditMark" in operation.metadata) && Object.hasOwn(operation, "memoryId"); }],
  memoryRecordWithDeclaredIds: ["copies the caller's declared ids without storing or comparing them; createMemoryRecord and memoryCallerRecord apply the primitive boundary to that copy before any write", async (bad) => {
    if (typeof memoryRecordWithDeclaredIds !== "function") return false;
    const record = held(bad);
    if (!(await pure(memoryRecordWithDeclaredIds, record))) return false;
    const copy = memoryRecordWithDeclaredIds(record);
    if (copy === record || copy.orgId !== record.orgId) return false;
    try { memory.createMemoryRecord(copy); return false; } catch (error) { return isBoundaryRefusal(error); }
  }],
  // S8b's restore checks (in port 4a's base, after this census was written; port round 4b): restoreSnapshot runs the boundary first.
  assertMemorySnapshotRestoreExpectedState: ["compares a store's state fingerprint with the restore's own expectedStateFingerprint and throws on a mismatch; no record, block or link id, scope or tenant id is compared or kept", (bad) => keepsNothing(memory.assertMemorySnapshotRestoreExpectedState as never, { records: [held(bad)], blocks: [], links: [] }, {})],
  assertMemorySnapshotRestoreAllowed: ["the restore gate over held state and the restore's own options: it decides whether the whole restore may run and keeps nothing; restoreSnapshot passes its options through memoryActorOptions and its bundle through memoryRestoreBundle first", async (bad) => keepsNothing(memory.assertMemorySnapshotRestoreAllowed as never, { records: [], blocks: [], links: [] }, await heldBundle(bad), {}, { operationLog: true })],
  redactMemoryOperationContent: ["a pure transform of one log entry it is given", (bad) => pure(memory.redactMemoryOperationContent as never, { actorAgentId: bad("a1"), before: { id: "mem-1" } })],
  memoryOperationHasErasureContent: ["a pure predicate over supplied audit data; never reads or mutates a store", (bad) => pure(memory.memoryOperationHasErasureContent as never, { before: { sourceId: bad("mem-1") } }, "mem-1")],
  memoryBlockOperationHasContent: ["a pure predicate over one supplied log entry; it does not read or mutate a store", (bad) => pure(memory.memoryBlockOperationHasContent as never, { id: "op-1", kind: "block.update", createdAt: "2026-01-01T00:00:00.000Z", blockId: "b1", actorUserId: bad("u1") })],
  memoryOperationHasErasureResidual: ["the verification form of the same predicate over supplied audit data; never reads or mutates a store", (bad) => pure(memoryOperationHasErasureResidual as never, { before: { sourceId: bad("mem-1") } }, "mem-1")],
  memoryOperationHoldsErasedText: ["the verify's held-text check over supplied audit data (v3.8 fold); never reads or mutates a store", (bad) => pure(memoryOperationHoldsErasedText as never, { memoryId: "mem-2", before: { content: bad("held text") } }, "mem-1", "held text")],
  memoryOperationHeldUnknownOrgInPlace: ["a tenant view's count of a held unknown-org entry in the erased place over supplied audit data (v3.8 H2, lead steer (1)); reads no text, never reads or mutates a store", (bad) => pure(memoryOperationHeldUnknownOrgInPlace as never, { memoryId: "mem-2", before: { id: "mem-2", scope: "session", sessionId: bad("s") } }, "mem-1")],
  filterMemoryConsolidationReceipts: ["filters governance receipts by receipt, plan, cycle and bundle ids: no record, block or link id, scope or tenant id", (bad) => memory.filterMemoryConsolidationReceipts([{ id: "r1", planId: "p1" }] as never, { planId: "p1" }).length === 1 && memory.filterMemoryConsolidationReceipts([{ id: "r1", planId: "p1" }] as never, { planId: bad("p1") as string }).length === 0],
  filterMemoryConsolidationRollbackApplyResults: ["filters governance results by receipt and rehearsal ids: no record, block or link id, scope or tenant id", (bad) => memory.filterMemoryConsolidationRollbackApplyResults([{ id: "x1", receiptId: "r1" }] as never, { receiptId: "r1" }).length === 1 && memory.filterMemoryConsolidationRollbackApplyResults([{ id: "x1", receiptId: "r1" }] as never, { receiptId: bad("r1") as string }).length === 0],
  memoryRecordVisibleToScopeIdentity: ["a per-record predicate that only hides: every comparison is ===, so such a value sees nothing (the list helpers that call it check first)", (bad) => memory.memoryRecordVisibleToScopeIdentity(record0, ADA) && !memory.memoryRecordVisibleToScopeIdentity(record0, { ...ADA, ownerId: bad("ada") as string })],
  memoryAdmissionVerdict: ["a per-record predicate that only hides (the admission law); admittedMemoryRecords and searchMemoryRecords check the query first", (bad) => memory.memoryAdmissionVerdict(record0, { text: "x", scopes: ["user"], ...ADA }).admitted && !memory.memoryAdmissionVerdict(record0, { text: "x", scopes: ["user"], ...ADA, ownerId: bad("ada") } as never).admitted],
  memoryRecordTemporalVerdict: ["reads only a query's as-of time; no scope or tenant id is compared", (bad) => pure(memory.memoryRecordTemporalVerdict as never, held(bad), {})],
  resolveMemoryRetrievalPlan: ["plans from the query's text; no scope or tenant id is compared", (bad) => pure(memory.resolveMemoryRetrievalPlan as never, { text: "x", scopes: [bad("user")] })],
  memoryDeleteCallMayDelete: ["takes a call memoryAuditedDeleteCall read (and checked); a hand-made one throws", () => { try { memory.memoryDeleteCallMayDelete({ identity: undefined, acrossTenants: false, actor: undefined, tenancy: "single-org" }, record0); return false; } catch (error) { return error instanceof TypeError; } }],
  memoryCallerIdentity: ["returns the identity it was given; every caller checks it", (bad) => { const identity = { ownerId: bad("ada") as string }; return memory.memoryCallerIdentity({ identity }) === identity; }],
  memorySnapshotBundleFingerprint: ["a pure function of the bundle it is given: no store is read or written, no tenant decision", async (bad) => pure(memory.memorySnapshotBundleFingerprint as never, await heldBundle(bad))],
  memorySnapshotBundleToJson: ["a pure function of the bundle it is given", async (bad) => pure(memory.memorySnapshotBundleToJson as never, await heldBundle(bad))],
  memoryRecordToJson: ["the pure operation/legacy-record serializer; reads held state, compares no identity and writes nothing", async (bad) => {
    if (typeof memory.memoryRecordToJson !== "function") return false;
    // Probe an id the legacy serializer actually copies; orgId alone is omitted by that format.
    const record = { ...held(bad), ownerId: bad("ada") as string };
    if (!(await pure(memory.memoryRecordToJson as never, record))) return false;
    const json = memory.memoryRecordToJson(record);
    return json.id === record.id && json.ownerId === record.ownerId && json.tags === record.tags;
  }],
  applyConversationFactValidityPreference: ["a pure permutation of caller-supplied already-admitted rows; no store read/write or authorization decision, and no rows admitted or padded", async (bad) => {
    const rows = [{ record: { ...held(bad), id: "mem-held" }, score: 1 }, { record: record0, score: 0.5 }];
    const query = { text: "refunds", scopes: ["user"], ...ADA, ownerId: bad("ada") } as never;
    if (!(await pure(memory.applyConversationFactValidityPreference as never, rows, query))) return false;
    const result = memory.applyConversationFactValidityPreference(rows, query);
    return result.length === rows.length && new Set(result).size === rows.length && result.every((row) => rows.includes(row));
  }],
  diffMemorySnapshotBundles: ["a pure function of the two bundles it is given", async (bad) => pure(memory.diffMemorySnapshotBundles as never, await heldBundle(bad), await heldBundle(bad))],
  createMemoryConsolidationPlanFromBundle: ["a pure plan over held state; its writes go through applyConsolidationWrite or a restore, which check", async (bad) => pure(memory.createMemoryConsolidationPlanFromBundle as never, await heldBundle(bad))],
  createMemoryConsolidationPlanForRecordWrite: ["a pure plan over held state; its writes go through applyConsolidationWrite, which checks", async (bad) => pure(memory.createMemoryConsolidationPlanForRecordWrite as never, await heldBundle(bad), note())],
  createMemoryRestCyclePressureFromBundle: ["a pure measure of held state", async (bad) => pure(memory.createMemoryRestCyclePressureFromBundle as never, await heldBundle(bad))],
  createMemoryVersionSnapshot: ["a pure function of the held records, blocks and log it is given (round 3)", (bad) => pure(memory.createMemoryVersionSnapshot as never, { records: [held(bad)], blocks: [], operations: [] })],
  createMemorySnapshotBundle: ["a pure function of the held state it is given (round 3)", async (bad) => { const store = new InMemoryMemoryStore(NO_LEGS); return pure(memory.createMemorySnapshotBundle as never, { snapshot: await store.snapshot(), records: [held(bad)], blocks: [] }); }],
  assertPersistableMemoryRecord: ["the persistence check (a JSON round trip) of a record its caller already passed through the boundary (createMemoryRecord, memoryAdministratorRecord) or holds (a temporal envelope or a consolidation of a held record); it keeps nothing and compares no tenant (round 3)", (bad) => keepsNothing(memory.assertPersistableMemoryRecord as never, held(bad))],
  assertPersistableMemoryBlock: ["the persistence check of a block createMemoryBlock or updateMemoryBlock already checked; it keeps nothing (round 3)", (bad) => keepsNothing(memory.assertPersistableMemoryBlock as never, { ...memory.createMemoryBlock({ label: "c", content: "x", scope: "user" }), ownerId: bad("ada") })],
  assertPersistableMemoryLink: ["the persistence check of a link createMemoryLink already checked; it keeps nothing (round 3)", (bad) => keepsNothing(memory.assertPersistableMemoryLink as never, { ...memory.createMemoryLink({ sourceId: "mem-1", targetId: "blk-1", kind: "supports" }), sourceId: bad("mem-1") })],
  memoryRecordWithTemporalEnvelope: ["applies an envelope to a held record; applyTemporalEnvelope checks its ids through the boundary first, and the envelope check refuses one that is not a string (round 3)", (bad) => { try { memory.memoryRecordWithTemporalEnvelope(record0, { ...createBitemporalEnvelope({ validFrom: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:00.000Z" }), supersedes: bad("mem-2") } as never); return false; } catch { return true; } }],
  partitionMemoryRecordsByTemporalVisibility: ["partitions held records by an as-of time; no id is compared (round 3)", (bad) => pure(memory.partitionMemoryRecordsByTemporalVisibility as never, [held(bad)], { validTime: "2026-10-01T00:00:00.000Z" })],
  memoryRecordTtlExpired: ["reads only metadata.expiresAt, a time (round 3)", (bad) => pure(memory.memoryRecordTtlExpired as never, { supersedes: [bad("mem-1")] }, Date.now())],
  memoryAdministratorChecked: ["the boundary itself, returning the refusal for memoryRestoreBundle's entry (probed through it): a boxed id comes back refused", (bad) => "refusal" in adminRecords.memoryAdministratorChecked([{ ...record0, orgId: bad("acme") }], "restoreSnapshot")],
  memoryNamesOrganization: ["a predicate over a value the boundary already passed: such a value names no organization", (bad) => refusals.memoryNamesOrganization("acme") && !refusals.memoryNamesOrganization(bad("acme"))],
  memoryAdministratorWriteAudit: ["reads held records a restore already checked, for its audit entry", (bad) => pure(memory.memoryAdministratorWriteAudit as never, [held(bad)], "multi-tenant", undefined)],
  memoryDeleteAuditEntry: ["takes a call memoryAuditedDeleteCall read, whose actor passed the boundary there; it checks the actor again (round 3), and a hand-made call throws", (bad) => { try { memory.memoryAuditedDeleteCall({ actor: { agentId: bad("a1") as string } }, "single-org", "mem-1"); return false; } catch (error) { if (!isBoundaryRefusal(error)) return false; } try { memory.memoryDeleteAuditEntry({ identity: undefined, acrossTenants: false, actor: undefined, tenancy: "single-org" }); return false; } catch (error) { return error instanceof TypeError; } }],
  memoryHeldTenantIdFields: ["reports held state; it compares nothing and writes nothing", (bad) => memory.memoryHeldTenantIdFields(held(bad)).join() === "orgId"],
  memoryRecordHoldsNonPrimitiveTenantId: ["reports held state", (bad) => memory.memoryRecordHoldsNonPrimitiveTenantId(held(bad))],
  findMemoryHeldTenantIds: ["reports held state", (bad) => memory.findMemoryHeldTenantIds([held(bad)]).length === 1],
  reportMemoryHeldTenantIds: ["reports held state", (bad) => { const records = [held(bad)]; return memory.reportMemoryHeldTenantIds(records) === records; }],
  memoryHeldTenantIdLoadReport: ["reports held state", (bad) => heldIds.memoryHeldTenantIdLoadReport([held(bad)]).heldTenantIds?.length === 1],
  resolveMemoryTenancy: ["the tenancy option, through the boundary with its own rule: such a value is a TypeError", (bad) => { try { memory.resolveMemoryTenancy(bad("multi-tenant")); return false; } catch (error) { return error instanceof TypeError; } }],
  supportsMemoryHeldTenantIdRewrite: ["a capability predicate", (bad) => memory.supportsMemoryHeldTenantIdRewrite(new InMemoryMemoryStore(NO_LEGS)) && !memory.supportsMemoryHeldTenantIdRewrite(bad("x"))],
  // S4c polish.
  memoryMetadataIdsChecked: ["the boundary itself for a restore's and an import's own refusal (probed through them): it returns a boxed id as refused, and keeps nothing", (bad) => typeof metadataIdsModule.memoryMetadataIdsChecked === "function" && metadataIdsModule.memoryMetadataIdsChecked({ supersedes: [bad("mem-1")] }).refused?.label === "metadata.supersedes[0]"],
  memoryHeldMetadataIds: ["reports held state (what the repair lists); it compares nothing and writes nothing", (bad) => typeof metadataIdsModule.memoryHeldMetadataIds === "function" && metadataIdsModule.memoryHeldMetadataIds({ provenance: { writerAgentId: bad("a1") } }).map((value) => value.label).join() === "metadata.provenance.writerAgentId"],
  // Predicate-pair recall: the caller binding a search's own query carries, read by the store after memoryCallerQuery checked it.
  predicatePairCaller: ["reads the query's own data text, retrieval.predicatePairRecall and ownerId, and an admission verdict; it binds only an ownerId that is a string, so such a value binds no caller. It compares no record and keeps nothing; a store's search takes the verdict memoryCallerQuery recorded after its boundary", async (bad) => {
    const pair = (ownerId: unknown) => ({ text: "Did I join the choir before pottery?", scopes: ["user"], ownerId, retrieval: { predicatePairRecall: true } }) as never;
    if (!(await pure(predicatePairCaller as never, pair(bad("ada"))))) return false;
    if (predicatePairCaller(pair("ada")) !== "ada" || predicatePairCaller(pair(bad("ada"))) !== undefined) return false;
    try { memory.memoryCallerQuery(pair(bad("ada"))); return false; } catch (error) { if (!isBoundaryRefusal(error)) return false; }
    return predicatePairCaller(memory.memoryCallerQuery(pair("ada")), true) === "ada";
  }],
  diagnosticCallerQuery: ["builds the diagnostic copy explainMemoryRecall searches with: it keeps the caller verdict but is never an admission (its copy binds no admitted caller), and the copy reaches records only through a store's search, whose memoryCallerQuery runs the boundary first", async (bad) => {
    const pair = (ownerId: unknown) => ({ text: "Did I join the choir before pottery?", scopes: ["user"], ownerId, retrieval: { predicatePairRecall: true } }) as never;
    const normalize = (retrieval: unknown) => ({ ...(retrieval as object) }) as never;
    if (!(await pure(diagnosticCallerQuery as never, pair(bad("ada")), normalize))) return false;
    const good = diagnosticCallerQuery(pair("ada"), normalize), refused = diagnosticCallerQuery(pair(bad("ada")), normalize);
    if (predicatePairCaller(good) !== "ada" || predicatePairCaller(good, true) !== undefined) return false;
    if (predicatePairCaller(refused) !== undefined || predicatePairCaller(refused, true) !== undefined) return false;
    try { memory.memoryCallerQuery(refused); return false; } catch (error) { return isBoundaryRefusal(error); }
  }],
  contextPackRowText: ["purely renders one caller-supplied MemoryRecord's labelled context-pack row text for the answer-support gate; reads no store, compares no tenant or record id, and mutates nothing", (bad) => pure(memory.contextPackRowText as never, held(bad))]
};

describe("the exported helpers: each one that takes such a value runs the boundary, or is named with the reason it needs none", () => {
  it("every such helper is classified", () => {
    const unclassified = exportedHelpers().filter((helper) => HELPER_PROBES[helper.name] === undefined && ONLY_HIDE[helper.name] === undefined).map((helper) => `${helper.name} (${helper.where})`);
    expect(unclassified).toEqual([]);
    expect(exportedHelpers().map((helper) => helper.name), "round 3: the check's two (createMemoryRecord, memoryDeleteAuditEntry) are found").toEqual(expect.arrayContaining(["createMemoryRecord", "memoryDeleteAuditEntry"]));
  });

  it.each(Object.keys(ONLY_HIDE))("%s needs none: its probe holds", async (name) => {
    for (const [label, bad] of VALUES) expect(await ONLY_HIDE[name]![1](bad), `${name}: ${label} (${ONLY_HIDE[name]![0]})`).toBe(true);
  });

  it.each(Object.keys(HELPER_PROBES))("%s refuses a value that is not a primitive", async (name) => {
    for (const [label, bad] of VALUES) expect(isBoundaryRefusal(await caught(() => HELPER_PROBES[name]!(bad))), `${name}: ${label}`).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// S4c polish (lead ruling 117(2) and (6)).
// ---------------------------------------------------------------------------------------------------------------------------

/** The helpers that take an operation actor, each with one call whose actor's id is `bad(...)`: every value a census actor probe gives. */
const ACTOR_HELPER_PROBES: Readonly<Record<string, HelperProbe>> = {
  memoryOperationActor: (bad) => memory.memoryOperationActor({ agentId: bad("a1") }, "createBlock"),
  memoryNamedId: (bad) => adminRecords.memoryNamedId(bad("a1"), "A memory put compares its actor.agentId"),
  memoryActorOptions: (bad) => memory.memoryActorOptions({ actor: { userId: bad("platform-admin") } }, "put"),
  memoryAuditedDeleteCall: (bad) => memory.memoryAuditedDeleteCall({ actor: { agentId: bad("a1") as string } }, "single-org", "mem-1"),
  memoryRestoreBundle: (bad) => memory.memoryRestoreBundle({ records: [] } as never, { actor: { userId: bad("platform-admin") as string } }, () => undefined),
  repairMemoryHeldTenantIds: (bad) => memory.repairMemoryHeldTenantIds(new InMemoryMemoryStore(NO_LEGS), { actor: { userId: bad("platform-admin") as string } }),
  createTenantScopedMemoryStore: (bad) => createTenantScopedMemoryStore(new InMemoryMemoryStore(NO_LEGS), ADA).put(note() as never, { actor: { agentId: bad("a1") as string } })
};

describe("the actor helpers (polish, ruling 117(2)): an actor's agentId and userId are non-empty strings, or absent", () => {
  it.each(Object.keys(ACTOR_HELPER_PROBES))("%s refuses each value that is not one, and each primitive that is not a non-empty string", async (name) => {
    for (const [label, bad] of [...VALUES, ...ACTOR_VALUES]) expect(isBoundaryRefusal(await caught(() => ACTOR_HELPER_PROBES[name]!(bad))), `${name}: ${label}`).toBe(true);
  });
});

describe.each(MODES)("%s: snapshot.restore entries (polish, ruling 117(6))", (mode: Mode) => {
  it.each(["in-memory", "file"] as const)("%s: a restore refused for its bundle logs exactly one snapshot.restore entry; one refused for its actor logs none, refused before any restore", async (kind) => {
    const file = kind === "file" ? path.join(await scratchDir(), "memory.json") : undefined;
    const store = (file !== undefined ? new FileMemoryStore(file, { ...NO_LEGS, tenancy: mode }) : new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode })) as unknown as AnyStore;
    const seeded = await seed(store);
    const reads: Reads = { count: 0, on: false };
    if (file !== undefined) countCalls(store as unknown as Record<string, unknown>, ["load", "flush"], reads);
    else countMapReads(store as unknown as Record<string, unknown>, ["records", "blocks", "links", "operations"], reads);
    let bundleCells = 0;
    let actorCells = 0;
    for (const [label, call] of PROBES["restoreSnapshot"]!) {
      const bundleRefusal = label.startsWith("bundle.");
      for (const [valueLabel, bad] of valuesFor(label)) {
        const before = JSON.parse(await state(store)) as RestoreState & { records: unknown[] };
        [reads.count, reads.on] = [0, true];
        const error = await caught(() => call(store, bad, seeded));
        reads.on = false;
        expect(isBoundaryRefusal(error), `${label} = ${valueLabel}: ${(error as Error | undefined)?.message}`).toBe(true);
        const after = JSON.parse(await state(store)) as RestoreState & { records: unknown[] };
        const added = after.operations.slice(before.operations.length);
        expect(JSON.stringify(after.records), `${label} = ${valueLabel}: nothing restored`).toBe(JSON.stringify(before.records));
        if (bundleRefusal) {
          expect(added.map((entry) => [entry.kind, entry.metadata?.["restoreRefused"] !== undefined]), `${label} = ${valueLabel}: its one refusal entry`).toEqual([["snapshot.restore", true]]);
          bundleCells += 1;
        } else {
          expect(added, `${label} = ${valueLabel}: no entry`).toEqual([]);
          expect(reads.count, `${label} = ${valueLabel}: refused before the store was read`).toBe(0);
          actorCells += 1;
        }
      }
    }
    expect([bundleCells, actorCells]).toEqual([VALUES.length * (4 + metadataProbes(() => undefined).length), 2 * (VALUES.length + ACTOR_VALUES.length)]);
  }, 60_000);
});

const CONSOLIDATION_TARGET_KINDS = ["archive_record", "promote_record_kind", "prune_record", "replay_record", "add_record"] as const;
type ConsolidationTargetKind = (typeof CONSOLIDATION_TARGET_KINDS)[number];

/** One declared target, so a refused id cannot be masked by an earlier action's lookup. */
function consolidationTargetPlan(kind: ConsolidationTargetKind, recordId: string): memory.MemoryConsolidationPlan {
  const mutations: Record<ConsolidationTargetKind, memory.MemoryConsolidationProposedMutation> = {
    archive_record: { kind: "archive_record", recordId, fromKind: "working", targetKind: "episodic", preserveProvenance: true },
    promote_record_kind: { kind: "promote_record_kind", recordId, fromKind: "working", toKind: "semantic", preserveProvenance: true },
    prune_record: { kind: "prune_record", recordId, reason: "expired", preserveTombstone: true },
    replay_record: { kind: "replay_record", recordId, outputArtifactKinds: [] },
    add_record: { kind: "add_record", record: { ...record0, id: recordId }, preserveProvenance: true }
  };
  const actionKinds: Record<ConsolidationTargetKind, memory.MemoryConsolidationActionKind> = {
    archive_record: "archive_working_memory",
    promote_record_kind: "promote_semantic_memory",
    prune_record: "prune_memory",
    replay_record: "replay_episode",
    add_record: "write_memory_record"
  };
  return {
    id: "plan-census",
    fingerprint: "census-fingerprint",
    generatedAt: record0.createdAt,
    sourceBundleId: "bundle-census",
    sourceSnapshotId: "snapshot-census",
    status: "ready",
    summary: {},
    rollback: {},
    gates: [],
    actions: [{
      id: "action-census",
      kind: actionKinds[kind],
      phase: kind === "replay_record" ? "replay" : "mutate",
      priority: "medium",
      label: "Census target",
      detail: "Check one target before store observation",
      dependsOnActionIds: [],
      recordIds: [recordId],
      blockIds: [],
      linkIds: [],
      evidenceRefs: [],
      suggestedArtifactKinds: [],
      proposedMutation: mutations[kind]
    }]
  };
}

describe.each(CONSOLIDATION_TARGET_KINDS)("consolidationPlanMismatches: %s target boundary", (kind) => {
  it.each(VALUES)("refuses %s before looking up the target", async (_label, bad) => {
    const lookedUp: string[] = [];
    const error = await caught(() => memory.consolidationPlanMismatches(consolidationTargetPlan(kind, bad(record0.id) as string), (id) => {
      lookedUp.push(id);
      return record0;
    }));
    expect(error).toBeInstanceOf(TypeError);
    expect(isBoundaryRefusal(error)).toBe(true);
    expect(error).toMatchObject({ message: `A memory consolidationPlanMismatches compares its ${kind === "add_record" ? "record.id" : "recordId"} as a string; it was given an object.` });
    expect(lookedUp, "refused before any target lookup").toEqual([]);
  });

  it.each(["present", "missing"] as const)("looks up a valid primitive target once when %s", (presence) => {
    const lookedUp: string[] = [];
    const mismatches = memory.consolidationPlanMismatches(consolidationTargetPlan(kind, record0.id), (id) => {
      lookedUp.push(id);
      return presence === "present" ? { ...record0, kind: "working" } : undefined;
    });
    expect(lookedUp).toEqual([record0.id]);
    expect(mismatches).toEqual(kind === "add_record"
      ? (presence === "present" ? [`${record0.id} is already in the store`] : [])
      : (presence === "missing" ? [`${record0.id} is not in the store`] : []));
  });
});

describe("consolidationPlanMismatches: fromKind controls", () => {
  it.each(["archive_record", "promote_record_kind"] as const)("%s reports a changed kind after the exact target lookup", (kind) => {
    const lookedUp: string[] = [];
    const mismatches = memory.consolidationPlanMismatches(consolidationTargetPlan(kind, record0.id), (id) => {
      lookedUp.push(id);
      return { ...record0, kind: "episodic" };
    });
    expect(lookedUp).toEqual([record0.id]);
    expect(mismatches).toEqual([`${record0.id} is episodic now, not working`]);
  });
});
