/**
 * S4c round 2 on core's stores, `SqliteMemoryStore` and `VertexVectorSearchMemoryStore` (fake service): the census of their
 * public methods, as memory `memory-store-census.test.ts` takes it for the memory package's stores (lead ruling: one
 * boundary for every value a call takes from a caller).
 *
 * 1. The source census: each public method of the two classes is listed with the TypeScript compiler; one that takes a
 *    parameter must be probed below (`PROBES`), one with none named in `NO_PARAMETERS`. A new method fails until classified.
 * 2. The behavioural census: every probe, with a boxed `String`, an array and a `toJSON` object, in both tenancies, throws
 *    the boundary's refusal and leaves the store as it was (records, blocks and their versions, links, the operation log; a
 *    refused restore writes exactly its one `snapshot.restore` refusal entry), and Vertex's fake service is never called.
 * 3. One test per row that, at 454c5d1c0, answered as if it had done the call or wrote the value: `detachBlock` (no detach,
 *    a version bump and a `block.detach` entry), `attachBlock` (a boxed agent stored as its string), `updateBlock`
 *    (node:sqlite's binding `TypeError` for a boxed owner, a `JSON.stringify` of an array agent list), `deleteLink`,
 *    `listOperations`, `redactMemoryOperations` and `delete` (`false`, `[]`, `0`, `false`).
 * 4. Held records (the lead's ruling: fail closed at read time, never rewrite): a row whose `record_json` holds an `orgId` of
 *    `["acme"]` is no tenant's own; the repair (`rewriteHeldTenantIds`, `repairMemoryHeldTenantIds`) is a dry run unless
 *    applied, and each rewrite is one audited `record.put` entry.
 * 5. Round 3, the actor and metadata positions: the source census lists each method with an `actor` parameter or options that
 *    carry one, and each needs an actor probe; every probe of the operation actor's `agentId` and `userId`, and of each id a
 *    record's `metadata` holds (the store layer's `MEMORY_RECORD_METADATA_ID_POSITIONS`), refuses as above, so the store's own
 *    export still restores with `replaceOperations: true`. A row the store cannot read as a record is reported
 *    (`MemoryUnreadableRecordWarning`), not dropped in silence.
 * 6. S4c polish 3, red first at aece53bee: a file store's snapshot export, from a log that held an entry whose actor id is
 *    `true`, `5` or `""`, restores into core SQLite with its log (`replaceOperations: true`), and its portable bundle imports.
 *    The file store keeps only the `""` entry; it sets the others aside, as at 586d556d1 and e8b954dad (at aece53bee it kept
 *    them, so SQLite's restore threw node:sqlite's binding `TypeError` for `true` and stored `5` as `"5.0"`).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, describe, expect, it, vi } from "vitest";

import * as memory from "@omega/memory";
import { MemoryScopeError, type MemoryTenancy } from "@omega/memory";
import { VertexVectorSearchMemoryStore } from "./memory-vertex-vector-search.js";
import { createVertexVectorSearchFakeService } from "./memory-vertex-vector-search-fake.js";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryRecord } from "./types.js";

/** An export this round adds, read from the package as it is, so a tree without it fails an assertion, not its import. */
function api<K extends "findMemoryHeldTenantIds" | "repairMemoryHeldTenantIds">(name: K): (typeof memory)[K] {
  const value = (memory as unknown as Record<string, unknown>)[name];
  expect(typeof value, `@omega/memory exports ${name}`).toBe("function");
  return value as (typeof memory)[K];
}
const findMemoryHeldTenantIds: typeof memory.findMemoryHeldTenantIds = (...args) => api("findMemoryHeldTenantIds")(...args);
const repairMemoryHeldTenantIds: typeof memory.repairMemoryHeldTenantIds = (...args) => api("repairMemoryHeldTenantIds")(...args);

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-core-store-census-"));
  dirs.push(dir);
  return join(dir, name);
}

const MODES = ["multi-tenant", "single-org"] as const;
const ADA = { ownerId: "ada", orgId: "acme" } as const;
const ADMIN = { userId: "platform-admin" } as const;
const AT = "2026-10-01T00:00:00.000Z";
const note = (extra: Record<string, unknown> = {}) => ({ scope: "user", ...ADA, content: "ada wants refunds by card", tags: [], importance: 0.5, ...extra });
const VALUES: ReadonlyArray<readonly [string, (s: string) => unknown]> = [
  ["new String(s)", (s) => new String(s)],
  ["[s]", (s) => [s]],
  ["{ toJSON: () => s }", (s) => ({ toJSON: () => s })]
];
/** S4c polish: an actor's agentId and userId are non-empty strings, or absent; an actor position takes these too. */
const ACTOR_VALUES: ReadonlyArray<readonly [string, (s: string) => unknown]> = [
  ["5", () => 5],
  ["null", () => null],
  ["true", () => true],
  ["5n", () => 5n],
  ["Symbol(s)", (s) => Symbol(s)],
  ['""', () => ""]
];
const valuesFor = (label: string): ReadonlyArray<readonly [string, (s: string) => unknown]> => (/(^|\.)actor\.(agentId|userId)/.test(label) ? [...VALUES, ...ACTOR_VALUES] : VALUES);
async function caught(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}
function isBoundaryRefusal(error: unknown): boolean {
  if (error instanceof MemoryScopeError) return /compares .+ as a string, and it was given (an object|a function)\./.test(error.message);
  if (!(error instanceof TypeError)) return false;
  return (
    /^A memory \w+ compares .+ as a string; it was given (an object|a function)\.$/.test(error.message) ||
    /^A memory \w+ compares its actor\.(agentId|userId) as a string; it was given (null|a number|a boolean|a bigint|a symbol)\.$/.test(error.message) ||
    /^A memory \w+ compares its actor\.(agentId|userId) as a non-empty string; it was given an empty string\.$/.test(error.message) ||
    /^\w+ keeps an? (record|block|link|operation)'s .+ only as .+, so it \w+ nothing: .+ is not one; it was given (an object|a function)\.$/.test(error.message) ||
    /^restoreSnapshot keeps a record's metadata\..+ only as a primitive \(a string\), so it restored nothing: record \d+'s metadata\..+ is not one; it was given (an object|a function)\. Repair the record in the store it was exported from with omega memory repair-tenant-ids \(or repairMemoryHeldTenantIds\), then export again\.$/.test(error.message) ||
    /^rewriteHeldTenantIds writes record .+ only as a primitive \(a string\), so it wrote nothing: its target is not one; it was given an object\.$/.test(error.message)
  );
}

// 1. The source census --------------------------------------------------------------------------------------------------

const SRC = join(fileURLToPath(new URL(".", import.meta.url)));
function publicMethods(file: string, className: string): Array<{ readonly name: string; readonly parameters: number; readonly actor?: string }> {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const found: Array<{ name: string; parameters: number; actor?: string }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name?.text === className) {
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member)) continue;
        const modifiers = ts.getModifiers(member) ?? [];
        if (modifiers.some((modifier) => [ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword, ts.SyntaxKind.StaticKeyword].includes(modifier.kind))) continue;
        // Round 3: the parameter that carries the operation actor, by name (`actor`) or by its options type.
        const actor = member.parameters.find((parameter) => parameter.name.getText(source) === "actor" || ACTOR_OPTION_TYPES.test(parameter.type?.getText(source) ?? ""));
        found.push({ name: member.name.getText(source), parameters: member.parameters.length, ...(actor !== undefined ? { actor: actor.name.getText(source) } : {}) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The option types that carry the operation actor a logged write records. */
const ACTOR_OPTION_TYPES = /\b(MemoryStoreMutationOptions|MemoryDeleteOptions|MemorySnapshotRestoreOptions|MemoryHeldTenantIdRewriteOptions)\b/;
const BAD_AGENT = (bad: (s: string) => unknown) => ({ agentId: bad("a1") });
const BAD_USER = (bad: (s: string) => unknown) => ({ userId: bad("platform-admin") });
/** The id positions of a record's metadata the store layer checks (read from the package, so a tree without them fails an assertion). */
function metadataPositions(): ReadonlyArray<{ readonly path: readonly string[]; readonly list?: boolean }> {
  const positions = (memory as unknown as { MEMORY_RECORD_METADATA_ID_POSITIONS?: ReadonlyArray<{ path: readonly string[]; list?: boolean }> }).MEMORY_RECORD_METADATA_ID_POSITIONS;
  return positions ?? [{ path: ["supersedes"], list: true }, { path: ["provenance", "writerAgentId"] }];
}
const metadataAt = (path: readonly string[], value: unknown): Record<string, unknown> => path.reduceRight<unknown>((inner, key) => key === "[]" ? [inner] : ({ [key]: inner }), value) as Record<string, unknown>;
function metadataProbes(take: (s: AnyStore, metadata: Record<string, unknown>, seeded: Seeded) => unknown): Probe[] {
  return metadataPositions().flatMap((position): Probe[] => [
    [`record.metadata.${position.path.join(".")}`, (s, bad, seeded) => { const value = bad("mem-other"); return take(s, metadataAt(position.path, position.list === true && Array.isArray(value) ? new String(value[0]) : value), seeded); }],
    ...(position.list === true ? [[`record.metadata.${position.path.join(".")}[0]`, (s, bad, seeded) => take(s, metadataAt(position.path, [bad("mem-other")]), seeded)] as Probe] : [])
  ]);
}

type RestoreState = { operations: Array<{ kind: string; metadata?: Record<string, unknown> }> };
type AnyStore = Record<string, (...args: unknown[]) => Promise<unknown> | unknown>;
interface Seeded {
  readonly recordId: string;
  readonly blockId: string;
  readonly linkId: string;
  readonly bundle?: Record<string, unknown[]>;
}
type Probe = readonly [string, (store: AnyStore, bad: (s: string) => unknown, seeded: Seeded) => unknown];
const tampered = (seeded: Seeded, list: string, field: string, value: unknown) => {
  const items = [...(seeded.bundle![list] ?? [])] as Record<string, unknown>[];
  items[0] = { ...items[0], [field]: value };
  return { ...seeded.bundle, [list]: items };
};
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
    ["record.orgId", (s, bad) => s["putExact"]!({ ...note({ orgId: bad("acme") }), id: "mem-x", createdAt: AT, updatedAt: AT })],
    ["record.id", (s, bad) => s["putExact"]!({ ...note(), id: bad("mem-x"), createdAt: AT, updatedAt: AT })],
    ...metadataProbes((s, metadata) => s["putExact"]!({ ...note({ metadata }), id: "mem-x", createdAt: AT, updatedAt: AT }))
  ],
  search: [["query.scopes[0]", (s, bad) => s["search"]!({ text: "refunds", scopes: [bad("user")], ...ADA })], ["query.ownerId", (s, bad) => s["search"]!({ text: "refunds", scopes: ["user"], ...ADA, ownerId: bad("ada") })]],
  list: [["scope", (s, bad) => s["list"]!(bad("user"), { identity: ADA })], ["identity.ownerId", (s, bad) => s["list"]!(undefined, { identity: { ...ADA, ownerId: bad("ada") } })]],
  '[Symbol.for("omega.memory.findLive")]': FIND_LIVE_PROBES,
  '[Symbol.for("omega.memory.applyDreamRollback")]': DREAM_ROLLBACK_PROBES,
  listSessionRecords: [["sessionId", (s, bad) => s["listSessionRecords"]!(bad("session-1"), undefined, { identity: ADA })], ["scope", (s, bad) => s["listSessionRecords"]!("session-1", bad("user"), { identity: ADA })], ["identity.ownerId", (s, bad) => s["listSessionRecords"]!("session-1", undefined, { identity: { ...ADA, ownerId: bad("ada") } })]],
  delete: [
    ["id", (s, bad, seeded) => s["delete"]!(bad(seeded.recordId), { identity: ADA })],
    ["identity.ownerId", (s, bad, seeded) => s["delete"]!(seeded.recordId, { identity: { ...ADA, ownerId: bad("ada") } })],
    ["opts.actor.agentId", (s, bad, seeded) => s["delete"]!(seeded.recordId, { identity: ADA, actor: BAD_AGENT(bad) })],
    ["opts.actor.userId (allTenants)", (s, bad, seeded) => s["delete"]!(seeded.recordId, { allTenants: true, actor: BAD_USER(bad) })]
  ],
  recordErasedIds: [["ids[0]", (s, bad, seeded) => s["recordErasedIds"]!([bad(seeded.recordId)])]],
  forgetErasedIds: [["ids[0]", (s, bad, seeded) => s["forgetErasedIds"]!([bad(seeded.recordId)])]],
  erasedRecordIdsAmong: [["records[0].id", (s, bad, seeded) => s["erasedRecordIdsAmong"]!([{ ...note(), id: bad(seeded.recordId) }])], ["records[0].orgId", (s, bad, seeded) => s["erasedRecordIdsAmong"]!([{ ...note({ orgId: bad("acme") }), id: seeded.recordId }])]],
  redactMemoryOperations: [["memoryId", (s, bad, seeded) => s["redactMemoryOperations"]!(bad(seeded.recordId))]],
  eraseBlock: [["id", (s, bad, seeded) => s["eraseBlock"]!(bad(seeded.blockId))]],
  createBlock: [["block.ownerId", (s, bad) => s["createBlock"]!({ label: "c", content: "x", scope: "user", ownerId: bad("ada") })], ["block.agentIds[0]", (s, bad) => s["createBlock"]!({ label: "c", content: "x", scope: "user", agentIds: [bad("a3")] })], ["actor.agentId", (s, bad) => s["createBlock"]!({ label: "c", content: "x", scope: "user" }, BAD_AGENT(bad))]],
  updateBlock: [
    ["id", (s, bad, seeded) => s["updateBlock"]!(bad(seeded.blockId), { label: "renamed" })],
    ["patch.ownerId", (s, bad, seeded) => s["updateBlock"]!(seeded.blockId, { ownerId: bad("bob") })],
    ["patch.workspaceId", (s, bad, seeded) => s["updateBlock"]!(seeded.blockId, { workspaceId: bad("w2") })],
    ["patch.agentIds[0]", (s, bad, seeded) => s["updateBlock"]!(seeded.blockId, { agentIds: [bad("a9")] })],
    ["actor.userId", (s, bad, seeded) => s["updateBlock"]!(seeded.blockId, { label: "renamed" }, BAD_USER(bad))]
  ],
  listBlocks: [["filter.ids[0]", (s, bad, seeded) => s["listBlocks"]!({ ids: [bad(seeded.blockId)] })], ["filter.agentId", (s, bad) => s["listBlocks"]!({ agentId: bad("a1") })]],
  attachBlock: [["id", (s, bad, seeded) => s["attachBlock"]!(bad(seeded.blockId), "a3")], ["agentId", (s, bad, seeded) => s["attachBlock"]!(seeded.blockId, bad("a3"))], ["actor.agentId", (s, bad, seeded) => s["attachBlock"]!(seeded.blockId, "a3", BAD_AGENT(bad))]],
  detachBlock: [["id", (s, bad, seeded) => s["detachBlock"]!(bad(seeded.blockId), "a1")], ["agentId", (s, bad, seeded) => s["detachBlock"]!(seeded.blockId, bad("a1"))], ["actor.agentId", (s, bad, seeded) => s["detachBlock"]!(seeded.blockId, "a1", BAD_AGENT(bad))]],
  createLink: [["link.sourceId", (s, bad, seeded) => s["createLink"]!({ sourceId: bad(seeded.recordId), targetId: seeded.blockId, kind: "supports" })], ["link.metadata.alsoRejectedRecordId", (s, bad, seeded) => s["createLink"]!({ sourceId: seeded.recordId, targetId: seeded.blockId, kind: "supports", metadata: { alsoRejectedRecordId: bad(seeded.recordId) } })], ["actor.agentId", (s, bad, seeded) => s["createLink"]!({ sourceId: seeded.recordId, targetId: seeded.blockId, kind: "supports" }, BAD_AGENT(bad))]],
  deleteLink: [["id", (s, bad, seeded) => s["deleteLink"]!(bad(seeded.linkId))], ["actor.userId", (s, bad, seeded) => s["deleteLink"]!(seeded.linkId, BAD_USER(bad))]],
  listOperations: [["filter.memoryId", (s, bad, seeded) => s["listOperations"]!({ memoryId: bad(seeded.recordId) })], ["filter.blockId", (s, bad, seeded) => s["listOperations"]!({ blockId: bad(seeded.blockId) })]],
  project: [["options.scope", (s, bad) => s["project"]!({ scope: bad("user") })]],
  snapshot: [["options.ownerId", (s, bad) => s["snapshot"]!({ ownerId: bad("ada") })]],
  exportSnapshot: [["options.scope", (s, bad) => s["exportSnapshot"]!({ scope: bad("user") })]],
  restoreSnapshot: [
    ["bundle.records[0].orgId", (s, bad, seeded) => s["restoreSnapshot"]!(tampered(seeded, "records", "orgId", bad("acme")), { allowFingerprintMismatch: true, actor: ADMIN })],
    ["bundle.links[0].sourceId", (s, bad, seeded) => s["restoreSnapshot"]!(tampered(seeded, "links", "sourceId", bad(seeded.recordId)), { allowFingerprintMismatch: true, actor: ADMIN })],
    // S4c polish (lead ruling 117(3), decision 4 flipped): a bundle record's metadata ids, each position.
    ...metadataProbes((s, metadata, seeded) => s["restoreSnapshot"]!(tampered(seeded, "records", "metadata", metadata), { allowFingerprintMismatch: true, actor: ADMIN })).map(([label, call]): Probe => [`bundle.records[0].${label.replace(/^record\./, "")}`, call]),
    // Round 3: an honest bundle with an actor that is not a primitive is refused before anything, its refusal entry included.
    ["options.actor.agentId", (s, bad, seeded) => s["restoreSnapshot"]!(seeded.bundle, { allowFingerprintMismatch: true, actor: BAD_AGENT(bad) })],
    ["options.actor.userId (replaceOperations)", (s, bad, seeded) => s["restoreSnapshot"]!(seeded.bundle, { allowFingerprintMismatch: true, replaceOperations: true, actor: BAD_USER(bad) })]
  ],
  rewriteHeldTenantIds: [["id", (s, bad, seeded) => s["rewriteHeldTenantIds"]!(bad(seeded.recordId), { orgId: "acme" }, { actor: ADMIN })], ["targets.orgId", (s, bad, seeded) => s["rewriteHeldTenantIds"]!(seeded.recordId, { orgId: bad("acme") }, { actor: ADMIN })], ["options.actor.agentId", (s, bad, seeded) => s["rewriteHeldTenantIds"]!(seeded.recordId, { orgId: "acme" }, { actor: BAD_AGENT(bad) })]],
  vectorSearch: [["request.recordIds[0]", (s, bad, seeded) => s["vectorSearch"]!({ text: "x", recordIds: [bad(seeded.recordId)], scopes: ["user"] })], ["request.scopes[0]", (s, bad, seeded) => s["vectorSearch"]!({ text: "x", recordIds: [seeded.recordId], scopes: [bad("user")] })]]
};
const NO_PARAMETERS: Readonly<Record<string, string>> = {
  describe: "the store's id, name and capabilities",
  listLinks: "every link, no filter",
  erasedIds: "the ids on the erased list, no filter",
  close: "closes the database or the client",
  indexVectors: "embeds the records the store holds",
  "[MEMORY_TOMBSTONE_AUDIT_ENTRY_IDS]": "the ids of the store's own tombstone audit entries, read from its table",
  physicalErasureResidual: "a capability flag: whether the last delete or redaction left page images in the WAL that a blocked checkpoint could not fold; no argument, no record or id"
};

describe("the source census: every public method of SqliteMemoryStore and VertexVectorSearchMemoryStore is classified", () => {
  it.each([
    ["SqliteMemoryStore", join(SRC, "sqlite.ts")],
    ["VertexVectorSearchMemoryStore", join(SRC, "memory-vertex-vector-search.ts")]
  ] as const)("%s", (className, file) => {
    const methods = publicMethods(file, className);
    expect(methods.length).toBeGreaterThan(5);
    const unclassified = methods.filter((method) => (method.parameters > 0 ? PROBES[method.name] === undefined : NO_PARAMETERS[method.name] === undefined)).map((method) => method.name);
    expect(unclassified).toEqual([]);
    // Round 3: each method that takes an actor has an actor probe.
    const unprobed = methods.filter((method) => method.actor !== undefined && !(PROBES[method.name] ?? []).some(([label]) => /(^|\.)actor\.(agentId|userId)/.test(label))).map((method) => `${method.name}(${method.actor})`);
    expect(unprobed).toEqual([]);
  });

  it("the actor positions (round 3): SqliteMemoryStore's logged writes, Vertex's put and delete", () => {
    const actors = (file: string, className: string) => publicMethods(file, className).filter((method) => method.actor !== undefined).map((method) => method.name).sort();
    expect(actors(join(SRC, "sqlite.ts"), "SqliteMemoryStore")).toEqual(["attachBlock", "createBlock", "createLink", "delete", "deleteLink", "detachBlock", "put", "restoreSnapshot", "rewriteHeldTenantIds", "updateBlock"]);
    expect(actors(join(SRC, "memory-vertex-vector-search.ts"), "VertexVectorSearchMemoryStore")).toEqual(["delete", "put"]);
  });
});

// 2. The behavioural census ---------------------------------------------------------------------------------------------

async function state(store: AnyStore): Promise<string> {
  const shown = (_key: string, value: unknown): unknown => (typeof value === "bigint" ? `<bigint ${value}>` : typeof value === "symbol" ? `<${String(value)}>` : value); // polish: a wrongly logged bigint or symbol is shown, not thrown on
  return JSON.stringify({ records: await store["list"]!(undefined, { allTenants: true }), blocks: await store["listBlocks"]!(), links: await store["listLinks"]!(), operations: await store["listOperations"]!() }, shown);
}
async function seed(store: AnyStore): Promise<Seeded> {
  const record = (await store["put"]!(note(), { actor: ADMIN })) as MemoryRecord;
  const block = (await store["createBlock"]!({ label: "core", content: "ada's block", scope: "user", ownerId: "ada", workspaceId: "w1", agentIds: ["a1", "a2"] })) as { id: string };
  const link = (await store["createLink"]!({ sourceId: record.id, targetId: block.id, kind: "supports" })) as { id: string };
  return { recordId: record.id, blockId: block.id, linkId: link.id, bundle: (await store["exportSnapshot"]!({})) as Record<string, unknown[]> };
}
/** The SQLite store's statements, counted while `on`: a refusal must come before the database is read. */
interface Reads {
  count: number;
  on: boolean;
}
function countStatements(store: AnyStore, reads: Reads): void {
  const db = (store as unknown as { db: Record<string, (...a: unknown[]) => unknown> }).db;
  for (const name of ["prepare", "exec"]) {
    const original = db[name]!.bind(db);
    db[name] = (...args: unknown[]) => {
      if (reads.on) reads.count += 1;
      return original(...args);
    };
  }
}
async function probeAll(store: AnyStore, methods: readonly string[], seeded: Seeded, read: (() => Promise<string>) | undefined, reads?: Reads): Promise<string[]> {
  const failures: string[] = [];
  let before = read !== undefined ? await read() : "";
  for (const method of methods) {
    for (const [label, call] of PROBES[method] ?? []) {
      for (const [valueLabel, bad] of valuesFor(label)) {
        const where = `${method} ${label} = ${valueLabel}`;
        if (reads !== undefined) [reads.count, reads.on] = [0, true];
        const error = await caught(() => call(store, bad, seeded));
        if (reads !== undefined) reads.on = false;
        if (!isBoundaryRefusal(error)) {
          failures.push(`${where}: ${error === undefined ? "answered without throwing" : `${(error as Error).name}: ${(error as Error).message}`}`);
          continue;
        }
        const entry = method === "restoreSnapshot" && label.startsWith("bundle."); // round 3: never for its actor
        if (reads !== undefined && reads.count > 0 && !entry) failures.push(`${where}: refused only after ${reads.count} statements`);
        if (read === undefined) continue;
        const now = await read();
        if (entry) {
          const [was, is] = [JSON.parse(before), JSON.parse(now)] as [RestoreState, RestoreState];
          const added = is.operations.slice(was.operations.length);
          if (added.length !== 1 || added[0]!.kind !== "snapshot.restore" || added[0]!.metadata?.["restoreRefused"] === undefined || JSON.stringify({ ...is, operations: was.operations }) !== JSON.stringify(was)) failures.push(`${where}: not exactly its one refusal entry`);
        } else if (now !== before) failures.push(`${where}: the store changed`);
        before = now;
      }
    }
  }
  return failures;
}
const withParameters = (file: string, className: string) => publicMethods(file, className).filter((method) => method.parameters > 0).map((method) => method.name);

describe.each(MODES)("%s: the behavioural census", (mode: MemoryTenancy) => {
  it("SqliteMemoryStore refuses every probe and changes nothing (a refused restore: its one entry)", async () => {
    const store = (await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy: mode })) as unknown as AnyStore;
    const seeded = await seed(store);
    const reads: Reads = { count: 0, on: false };
    countStatements(store, reads);
    expect(await probeAll(store, withParameters(join(SRC, "sqlite.ts"), "SqliteMemoryStore"), seeded, () => state(store), reads)).toEqual([]);
    store["close"]!();
  });

  it("VertexVectorSearchMemoryStore refuses every probe before its (fake) service is called", async () => {
    const fake = createVertexVectorSearchFakeService();
    const store = (await VertexVectorSearchMemoryStore.open({ indexName: fake.indexName, endpointName: fake.endpointName, deployedIndexId: fake.deployedIndexId, queryBaseUrl: fake.queryBaseUrl, vectorDimensions: fake.dimensions, transport: fake.transport, embedder: null, tenancy: mode })) as unknown as AnyStore;
    const calls = fake.calls.length;
    expect(await probeAll(store, withParameters(join(SRC, "memory-vertex-vector-search.ts"), "VertexVectorSearchMemoryStore"), { recordId: "mem-1", blockId: "blk-1", linkId: "lnk-1" }, undefined)).toEqual([]);
    expect(fake.calls.length, "the service was never called").toBe(calls);
  });
});

// 3. One test per row that answered as if it had done the call, or wrote the value -------------------------------------

async function opened(mode: MemoryTenancy): Promise<{ store: SqliteMemoryStore; file: string; seeded: Seeded }> {
  const file = scratchFile("memory.db");
  const store = await SqliteMemoryStore.open(file, { tenancy: mode });
  return { store, file, seeded: await seed(store as unknown as AnyStore) };
}
async function expectRefusedUnchanged(store: SqliteMemoryStore, label: string, call: () => unknown, pattern: RegExp, errorClass: new (...a: never[]) => Error = TypeError): Promise<void> {
  const before = await state(store as unknown as AnyStore);
  const error = await caught(call);
  expect(error, label).toBeInstanceOf(errorClass);
  expect((error as Error).message, label).toMatch(pattern);
  expect(await state(store as unknown as AnyStore), `${label}: nothing changed, no version bump, no log entry`).toBe(before);
}

describe.each(MODES)("%s: SqliteMemoryStore, row by row", (mode: MemoryTenancy) => {
  it("detachBlock: an agent id that is not a primitive is refused; the block stays attached, its version and log unchanged", async () => {
    const { store, seeded } = await opened(mode);
    for (const [label, bad] of VALUES) await expectRefusedUnchanged(store, label, () => store.detachBlock(seeded.blockId, bad("a1") as string), /^A memory detachBlock compares its agentId as a string; it was given an object\.$/);
    const [block] = await store.listBlocks({ ids: [seeded.blockId] });
    expect([block!.agentIds, block!.version]).toEqual([["a1", "a2"], 1]);
    expect((await store.detachBlock(seeded.blockId, "a1")).agentIds).toEqual(["a2"]);
    store.close();
  });

  it("attachBlock: a boxed agent id is refused, not stored as its string; an array gets the boundary's message", async () => {
    const { store, seeded } = await opened(mode);
    for (const [label, bad] of VALUES) await expectRefusedUnchanged(store, label, () => store.attachBlock(seeded.blockId, bad("a3") as string), /^A memory attachBlock compares its agentId as a string; it was given an object\.$/);
    expect((await store.attachBlock(seeded.blockId, "a3")).agentIds).toEqual(["a1", "a2", "a3"]);
    store.close();
  });

  it("updateBlock: a patch's ownerId, workspaceId or agentIds entry that is not a primitive gets the boundary's TypeError, never node:sqlite's", async () => {
    const { store, seeded } = await opened(mode);
    for (const [label, bad] of VALUES) {
      for (const [field, patch] of [["ownerId", { ownerId: bad("bob") }], ["workspaceId", { workspaceId: bad("w2") }], ["agentIds\\[0\\]", { agentIds: [bad("a9")] }]] as const) {
        await expectRefusedUnchanged(store, `${field} ${label}`, () => store.updateBlock(seeded.blockId, patch as never), new RegExp(`^updateBlock keeps a block's ${field} only as a primitive \\(a string\\), so it updated nothing: this block's ${field} is not one; it was given an object\\.$`));
      }
      await expectRefusedUnchanged(store, `id ${label}`, () => store.updateBlock(bad(seeded.blockId) as string, { label: "x" }), /^A memory updateBlock compares its block id as a string; it was given an object\.$/);
    }
    await expectRefusedUnchanged(store, "label 42", () => store.updateBlock(seeded.blockId, { label: 42 as unknown as string }), /^Refusing to store a memory block the read path would reject \(label must be a string\)/, Error);
    store.close();
  });

  it("updateBlock: an honest update, then the store's export, then a restore round-trips; a reopen keeps the block", async () => {
    const { store, file, seeded } = await opened(mode);
    await store.updateBlock(seeded.blockId, { ownerId: "bob", workspaceId: "w2", agentIds: ["a1", "a9"] }, ADMIN);
    await store.restoreSnapshot(await store.exportSnapshot(), { actor: ADMIN });
    store.close();
    const reopened = await SqliteMemoryStore.open(file, { tenancy: mode });
    expect((await reopened.listBlocks()).map((block) => [block.id, block.ownerId, block.workspaceId, block.agentIds, block.version])).toEqual([[seeded.blockId, "bob", "w2", ["a1", "a9"], 2]]);
    reopened.close();
  });

  it("createBlock: a non-primitive owner or agent gets the boundary's message, not '(unknown defect)' or 'value.trim'", async () => {
    const { store } = await opened(mode);
    for (const [label, bad] of VALUES) {
      await expectRefusedUnchanged(store, `owner ${label}`, () => store.createBlock({ label: "c", content: "x", scope: "user", ownerId: bad("ada") as string }), /^createBlock keeps a block's ownerId only as a primitive \(a string\), so it wrote nothing: this block's ownerId is not one; it was given an object\.$/);
      await expectRefusedUnchanged(store, `agent ${label}`, () => store.createBlock({ label: "c", content: "x", scope: "user", agentIds: [bad("a3") as string] }), /^createBlock keeps a block's agentIds\[0\] only as a primitive \(a string\), so it wrote nothing: this block's agentIds\[0\] is not one; it was given an object\.$/);
    }
    store.close();
  });

  it("delete, deleteLink, listOperations and redactMemoryOperations: an id that is not a primitive is refused (they answered false, false, [] and 0)", async () => {
    const { store, seeded } = await opened(mode);
    for (const [label, bad] of VALUES) {
      if (mode === "multi-tenant") await expectRefusedUnchanged(store, `delete ${label}`, () => store.delete(bad(seeded.recordId) as string, { identity: ADA }), /compares the delete's id as a string, and it was given an object/, MemoryScopeError);
      else await expectRefusedUnchanged(store, `delete ${label}`, () => store.delete(bad(seeded.recordId) as string), /^A memory delete compares the delete's id as a string; it was given an object\.$/);
      await expectRefusedUnchanged(store, `deleteLink ${label}`, () => store.deleteLink(bad(seeded.linkId) as string), /^A memory deleteLink compares its link id as a string; it was given an object\.$/);
      await expectRefusedUnchanged(store, `listOperations ${label}`, () => store.listOperations({ memoryId: bad(seeded.recordId) as string }), /^A memory listOperations compares its memoryId as a string; it was given an object\.$/);
      await expectRefusedUnchanged(store, `redact ${label}`, () => store.redactMemoryOperations(bad(seeded.recordId) as string), /^A memory redactMemoryOperations compares its memoryId as a string; it was given an object\.$/);
    }
    expect(await store.deleteLink(seeded.linkId)).toBe(true);
    store.close();
  });
});

describe.each(MODES)("%s: SqliteMemoryStore, the actor and metadata rows (round 3)", (mode: MemoryTenancy) => {
  it("a logged write whose actor's agentId or userId is not a primitive gets the boundary's TypeError, never node:sqlite's, and the store's own export still restores with replaceOperations", async () => {
    const { store, seeded } = await opened(mode);
    const bundle = await store.exportSnapshot(); // taken first: an export logs its own snapshot.create entry
    for (const [label, bad] of VALUES) {
      for (const field of ["agentId", "userId"] as const) {
        const actor = { [field]: bad("a1") } as never;
        const message = (call: string) => new RegExp(`^A memory ${call} compares its actor\\.${field} as a string; it was given an object\\.$`);
        await expectRefusedUnchanged(store, `put ${field} ${label}`, () => store.put(note() as never, { actor }), message("put"));
        await expectRefusedUnchanged(store, `delete ${field} ${label}`, () => store.delete(seeded.recordId, { identity: ADA, actor }), message("delete"));
        await expectRefusedUnchanged(store, `createBlock ${field} ${label}`, () => store.createBlock({ label: "c", content: "x", scope: "user" }, actor), message("createBlock"));
        await expectRefusedUnchanged(store, `updateBlock ${field} ${label}`, () => store.updateBlock(seeded.blockId, { label: "y" }, actor), message("updateBlock"));
        await expectRefusedUnchanged(store, `attachBlock ${field} ${label}`, () => store.attachBlock(seeded.blockId, "a3", actor), message("attachBlock"));
        await expectRefusedUnchanged(store, `detachBlock ${field} ${label}`, () => store.detachBlock(seeded.blockId, "a1", actor), message("detachBlock"));
        await expectRefusedUnchanged(store, `createLink ${field} ${label}`, () => store.createLink({ sourceId: seeded.recordId, targetId: seeded.blockId, kind: "supports" }, actor), message("createLink"));
        await expectRefusedUnchanged(store, `deleteLink ${field} ${label}`, () => store.deleteLink(seeded.linkId, actor), message("deleteLink"));
        await expectRefusedUnchanged(store, `restoreSnapshot ${field} ${label}`, () => store.restoreSnapshot(bundle, { replaceOperations: true, actor }), message("restoreSnapshot"));
      }
    }
    // The honest calls write their entries with the string ids, and the store's own export restores with its log.
    await store.put(note() as never, { actor: { agentId: "a1", userId: "u1" } });
    await store.detachBlock(seeded.blockId, "a1", { agentId: "a1" });
    expect((await store.listOperations({ actorAgentId: "a1" })).map((entry) => entry.kind)).toEqual(["record.put", "block.detach"]);
    await store.restoreSnapshot(await store.exportSnapshot(), { replaceOperations: true, actor: ADMIN });
    expect((await store.listOperations({ actorAgentId: "a1" })).length).toBe(2);
    store.close();
  });

  it("a put whose metadata holds an id that is not a primitive is refused before the database is written", async () => {
    const { store } = await opened(mode);
    for (const [label, bad] of VALUES) {
      await expectRefusedUnchanged(store, `put supersedes ${label}`, () => store.put(note({ metadata: { supersedes: [bad("mem-other")] } }) as never), /^A memory put compares its metadata\.supersedes\[0\] as a string; it was given an object\.$/);
      await expectRefusedUnchanged(store, `put writer ${label}`, () => store.put(note({ metadata: { provenance: { writerAgentId: bad("a1") } } }) as never), /^A memory put compares its metadata\.provenance\.writerAgentId as a string; it was given an object\.$/);
    }
    const honest = await store.put(note({ metadata: { supersedes: ["mem-other"], provenance: { writerAgentId: "a1" } } }) as never);
    expect(honest.metadata).toEqual({ supersedes: ["mem-other"], provenance: { writerAgentId: "a1" } });
    store.close();
  });

  it("a row the store cannot read as a record (a record_json workspaceId held as an array) is skipped and reported, not dropped in silence", async () => {
    const { store } = await opened(mode);
    const unreadable = { id: `mem-unreadable-${mode}`, scope: "user", ownerId: "ada", orgId: "acme", workspaceId: ["w1"], content: "held workspace", tags: [], importance: 0.5, createdAt: AT, updatedAt: AT };
    (store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db
      .prepare("INSERT INTO omega_memory (id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id, content, tags_json, importance, created_at, updated_at, metadata_json, record_json) VALUES (?, NULL, 'user', 'ada', 'acme', 'w1', NULL, NULL, ?, '[]', 0.5, ?, ?, NULL, ?)")
      .run(unreadable.id, unreadable.content, AT, AT, JSON.stringify(unreadable));
    const warnings: Array<{ name: string; code?: string; message: string }> = [];
    const listen = (warning: Error & { code?: string }) => warnings.push({ name: warning.name, ...(warning.code !== undefined ? { code: warning.code } : {}), message: warning.message });
    process.on("warning", listen);
    try {
      expect((await store.list(undefined, { allTenants: true })).map((record) => record.id)).not.toContain(unreadable.id);
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off("warning", listen);
    }
    const reported = warnings.filter((warning) => warning.code === "MEMORY_UNREADABLE_RECORD");
    expect(reported.map((warning) => warning.name)).toEqual(["MemoryUnreadableRecordWarning"]);
    expect(reported[0]!.message).toContain(`${unreadable.id} (workspaceId)`);
    const again: string[] = [];
    const count = (warning: Error & { code?: string }) => { if (warning.code === "MEMORY_UNREADABLE_RECORD") again.push(warning.message); };
    process.on("warning", count);
    try {
      await store.list(undefined, { allTenants: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off("warning", count);
    }
    expect(again, "each row is reported once per process").toEqual([]);
    store.close();
  });
});

// 4. Held records --------------------------------------------------------------------------------------------------------

/** A row as another writer left it: columns that bind, and a `record_json` whose `orgId` is `["acme"]`. */
function seedHeld(store: SqliteMemoryStore, id: string): void {
  const held = { id, scope: "user", ownerId: "ada", orgId: ["acme"], content: "ada wants refunds by card (held)", tags: [], importance: 0.5, createdAt: AT, updatedAt: AT };
  (store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db
    .prepare("INSERT INTO omega_memory (id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id, content, tags_json, importance, created_at, updated_at, metadata_json, record_json) VALUES (?, NULL, 'user', 'ada', 'acme', NULL, NULL, NULL, ?, '[]', 0.5, ?, ?, NULL, ?)")
    .run(id, held.content, AT, AT, JSON.stringify(held));
}

describe.each(MODES)("%s: SqliteMemoryStore's held records are owned by no one, and the repair audits each rewrite", (mode: MemoryTenancy) => {
  it("no tenant identity sees, searches or deletes the held row; the administrator's list returns it; the read keeps it", async () => {
    const { store } = await opened(mode);
    seedHeld(store, "mem-held");
    const identities = mode === "multi-tenant" ? [ADA] : [ADA, { ownerId: "ada" }];
    for (const identity of identities) {
      expect((await store.search({ text: "ada wants refunds by card", scopes: ["user"], ...identity, limit: 20 })).map((hit) => hit.record.id), JSON.stringify(identity)).not.toContain("mem-held");
      expect((await store.list(undefined, { identity })).map((found) => found.id), JSON.stringify(identity)).not.toContain("mem-held");
      expect(await store.delete("mem-held", { identity }), JSON.stringify(identity)).toBe(false);
    }
    const all = await store.list(undefined, { allTenants: true });
    expect(findMemoryHeldTenantIds(all).map((held) => held.id)).toEqual(["mem-held"]);
    store.close();
  });

  it("repair: a dry run changes nothing; the applied rewrite is one record.put entry naming it, and ada owns it again", async () => {
    const { store } = await opened(mode);
    seedHeld(store, "mem-held");
    const before = await state(store as unknown as AnyStore);
    expect((await repairMemoryHeldTenantIds(store)).held.map((held) => held.id)).toEqual(["mem-held"]);
    expect((await repairMemoryHeldTenantIds(store, { rewrites: { "mem-held": { orgId: "acme" } } })).planned).toHaveLength(1);
    expect(await state(store as unknown as AnyStore), "the dry runs wrote nothing").toBe(before);
    const ops = (await store.listOperations()).length;
    const report = await repairMemoryHeldTenantIds(store, { rewrites: { "mem-held": { orgId: "acme" } }, apply: true, actor: ADMIN });
    expect(report.rewritten).toMatchObject([{ id: "mem-held", audit: "operation-log" }]);
    const added = (await store.listOperations()).slice(ops);
    expect(added.map((entry) => [entry.kind, entry.memoryId, entry.actorUserId, entry.metadata])).toEqual([["record.put", "mem-held", "platform-admin", { tenantIdRepair: { fields: [{ field: "orgId", held: '["acme"]', to: "acme" }] } }]]);
    expect((await store.list(undefined, { identity: ADA })).map((found) => found.id)).toContain("mem-held");
    await store.restoreSnapshot(await store.exportSnapshot(), { actor: ADMIN });
    store.close();
  });
});

// S4c polish (lead ruling 117(3) and (6)) ---------------------------------------------------------------------------------

describe.each(MODES)("%s: SqliteMemoryStore, snapshot.restore entries and the release base's export (polish, ruling 117)", (mode: MemoryTenancy) => {
  it("a restore refused for its bundle logs exactly one snapshot.restore entry; one refused for its actor logs none, refused before any statement", async () => {
    const store = (await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy: mode })) as unknown as AnyStore;
    const seeded = await seed(store);
    const reads: Reads = { count: 0, on: false };
    countStatements(store, reads);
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
          expect(reads.count, `${label} = ${valueLabel}: refused before any statement`).toBe(0);
          actorCells += 1;
        }
      }
    }
    expect([bundleCells, actorCells]).toEqual([3 * (2 + metadataProbes(() => undefined).length), 2 * (VALUES.length + ACTOR_VALUES.length)]);
    store["close"]!();
  });

  it("an honest export taken at the release base (e32fc3759) restores byte-identical", async () => {
    const text = readFileSync(join(SRC, "..", "..", "memory", "src", "testdata", "memory-export-e32fc3759.json"), "utf8");
    const fixture = JSON.parse(text) as Record<string, unknown[]>;
    for (const replaceOperations of [false, true]) {
      const store = await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy: mode });
      await store.restoreSnapshot(JSON.parse(text) as never, { replaceOperations, actor: ADMIN, allowOrgRehome: true }); // an unsealed release-base bundle places its orgs only with the administrator's own allowOrgRehome (S8b)
      const again = (await store.exportSnapshot()) as unknown as Record<string, unknown[]>;
      for (const list of ["records", "blocks", "links"]) expect(JSON.stringify(again[list]), `${list} replaceOperations=${replaceOperations}`).toBe(JSON.stringify(fixture[list]));
      if (replaceOperations) expect(JSON.stringify(again["operations"]!.slice(0, fixture["operations"]!.length)), "the log").toBe(JSON.stringify(fixture["operations"]));
      store.close();
    }
  });

  it("a row whose metadata holds an id that is not a primitive: a restore of the store's export refuses it, naming the repair; the repair rewrites record_json and metadata_json, and the export then restores", async () => {
    const { store } = await opened(mode);
    const row = { id: "mem-held-meta", scope: "user", ownerId: "ada", orgId: "acme", content: "ada wants refunds by card (held metadata)", tags: [], importance: 0.5, createdAt: AT, updatedAt: AT, metadata: { supersedes: [["mem-a"]] } };
    (store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db
      .prepare("INSERT INTO omega_memory (id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id, content, tags_json, importance, created_at, updated_at, metadata_json, record_json) VALUES (?, NULL, 'user', 'ada', 'acme', NULL, NULL, NULL, ?, '[]', 0.5, ?, ?, ?, ?)")
      .run(row.id, row.content, AT, AT, JSON.stringify(row.metadata), JSON.stringify(row));
    const fresh = await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy: mode });
    const refusal = await caught(async () => fresh.restoreSnapshot(JSON.parse(JSON.stringify(await store.exportSnapshot())), { actor: ADMIN }));
    expect(refusal, "the restore refuses the record").toBeInstanceOf(TypeError);
    expect((refusal as Error).message).toMatch(/^restoreSnapshot keeps a record's metadata\.supersedes\[0\] only as a primitive \(a string\), so it restored nothing: record \d+'s metadata\.supersedes\[0\] is not one; it was given an object\. Repair the record in the store it was exported from with omega memory repair-tenant-ids \(or repairMemoryHeldTenantIds\), then export again\.$/);
    expect((await repairMemoryHeldTenantIds(store)).held).toEqual([{ id: "mem-held-meta", scope: "user", fields: [{ field: "metadata.supersedes[0]", held: '["mem-a"]' }] }]);
    await repairMemoryHeldTenantIds(store, { rewrites: { "mem-held-meta": { "metadata.supersedes[0]": "mem-a" } }, apply: true, actor: ADMIN });
    const stored = (store as unknown as { db: { prepare(sql: string): { get(...a: unknown[]): { metadata_json: string; record_json: string } } } }).db.prepare("SELECT metadata_json, record_json FROM omega_memory WHERE id = ?").get("mem-held-meta");
    expect([JSON.parse(stored.metadata_json), JSON.parse(stored.record_json).metadata]).toEqual([{ supersedes: ["mem-a"] }, { supersedes: ["mem-a"] }]);
    await fresh.restoreSnapshot(JSON.parse(JSON.stringify(await store.exportSnapshot())), { actor: ADMIN });
    expect((await fresh.list(undefined, { allTenants: true })).find((found) => found.id === "mem-held-meta")?.metadata).toEqual({ supersedes: ["mem-a"] });
    fresh.close();
    store.close();
  });
});

// S4c polish 3: a file store's export with a held log entry, into core SQLite --------------------------------------------

/** A file store's document as a store before S4c could leave it: one honest record, one held log entry, one honest entry. */
function heldLogFile(actor: Record<string, unknown>): string {
  const file = scratchFile("memory.json");
  const record = { ...note(), id: "mem-1", createdAt: AT, updatedAt: AT };
  const operations = [
    { id: "op-held", kind: "record.put", createdAt: AT, memoryId: "mem-1", ...actor },
    { id: "op-honest", kind: "record.put", createdAt: AT, memoryId: "mem-1", actorAgentId: "a1", actorUserId: "u1" }
  ];
  writeFileSync(file, `${JSON.stringify({ version: 2, records: [record], blocks: [], links: [], operations }, null, 2)}\n`);
  return file;
}

describe.each(MODES)("%s: a file store's export, from a log holding an entry whose actor id is true, 5 or the empty string, restores into SqliteMemoryStore with its log, and its portable bundle imports (polish 3)", (mode: MemoryTenancy) => {
  it.each([
    ["true", { actorAgentId: true }, "set aside"],
    ["5", { actorAgentId: 5 }, "set aside"],
    ['""', { actorAgentId: "" }, "kept"]
  ] as const)("actor.agentId %s: the file store's log, its snapshot export restored into core SQLite with replaceOperations: true, and its portable bundle imported into core SQLite", async (label, actor, fate) => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    try {
      const source = new memory.FileMemoryStore(heldLogFile(actor), { embedder: null, lexical: null, tenancy: mode, migratePlaintext: true });
      expect.soft((await source.listOperations()).map((entry) => entry.id), `${label}: the file store keeps only an empty-string entry`).toEqual(fate === "kept" ? ["op-held", "op-honest"] : ["op-honest"]);
      expect.soft(source.loadReport()?.unreadable, `${label}: the file store names a set-aside entry`).toEqual(fate === "kept" ? [] : [{ list: "operations", index: 0, id: "op-held", reason: "not a valid memory operation" }]);
      const bundle = JSON.parse(JSON.stringify(await source.exportSnapshot({ includeOperationChain: true }))) as memory.MemorySnapshotBundle;
      const exported = bundle.operations.map((entry) => entry.id);
      const db = await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy: mode });
      expect.soft(await caught(() => db.restoreSnapshot(bundle, { replaceOperations: true, actor: ADMIN })), `${label}: the restore into core SQLite with replaceOperations: true succeeds`).toBeUndefined();
      const log = await db.listOperations();
      expect.soft(log.map((entry) => entry.id).slice(0, exported.length), `${label}: core SQLite's log is the export's`).toEqual(exported);
      expect.soft(log.slice(exported.length).map((entry) => entry.kind), `${label}: then its own snapshot.restore entry`).toEqual(["snapshot.restore"]);
      const held = log.find((entry) => entry.id === "op-held");
      expect.soft(held === undefined ? "absent" : { actorAgentId: held.actorAgentId }, `${label}: core SQLite holds the kept entry as written, and not a set-aside one`).toEqual(fate === "kept" ? { actorAgentId: "" } : "absent");
      expect.soft((await db.list(undefined, { allTenants: true })).map((record) => record.id), `${label}: the record restored`).toEqual(["mem-1"]);
      db.close();
      // A multi-tenant store's own list names no tenant, so there the administrator's records go to exportPortableMemoryBundle.
      const portable =
        mode === "single-org"
          ? await memory.exportPortableMemoryBundleFromStore(source, { exporterId: "core-store-census" })
          : memory.exportPortableMemoryBundle(await source.list(undefined, { allTenants: true }), { exporterId: "core-store-census", operations: await source.listOperations() });
      expect.soft(portable.operations.map((entry) => entry.id).includes("op-held"), `${label}: the portable bundle carries only a kept entry`).toBe(fate === "kept");
      const into = await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy: mode });
      const result = await memory.importPortableMemoryBundle(JSON.parse(JSON.stringify(portable)), into);
      expect.soft(result.verification.violations, `${label}: the portable bundle verifies`).toEqual([]);
      expect.soft([result.refused, result.imported, result.notCarried], `${label}: the portable import into core SQLite imports the record (its log stays in the bundle: no importPortableState)`).toEqual([false, 1, ["operations"]]);
      expect.soft((await into.list(undefined, { allTenants: true })).map((record) => record.content), `${label}: core SQLite holds the record`).toEqual([note().content]);
      into.close();
    } finally {
      warn.mockRestore();
    }
  });
});
