/**
 * S4c polish (lead ruling 117(3) and (4)), red first at 586d556d1.
 *
 * (3) Decision 4 flipped: a restore and a portable import check a bundle record's metadata id positions
 * (`MEMORY_RECORD_METADATA_ID_POSITIONS`, through `memoryAdministratorChecked`'s record fields) as a put does. A value that is
 * not a primitive is refused with a message that names `omega memory repair-tenant-ids`; a restore logs its one `snapshot.restore`
 * refusal entry, an import appends nothing. At 586d556d1 both kept it as given: an in-process bundle whose `supersedes` held a
 * boxed id superseded nothing until the store's export went through JSON. The repair (`repairMemoryHeldTenantIds`, the command)
 * now lists and rewrites a held metadata id, so the store such an export came from can be repaired and exported again. An honest
 * export taken at the release base (`e32fc3759`, `testdata/memory-export-e32fc3759.json`) restores byte-identical.
 *
 * (4) A metadata value that is not an id is the caller's JSON data, and no deep check is added: `put` and a portable import
 * already refuse a value JSON would change (a `Date`); a boxed `String` is stored as the primitive it holds wherever JSON writes
 * the record; a restore writes an in-process bundle's `Date` as its ISO string. The memory docs (`memory/stores`) say so.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import * as memory from "./index.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemorySnapshotBundle } from "./index.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratchFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-restore-metadata-ids-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}

const MODES = ["multi-tenant", "single-org"] as const;
type Mode = (typeof MODES)[number];
const NO_LEGS = { embedder: null, lexical: null } as const;
const ADA = { ownerId: "ada", orgId: "acme" } as const;
const ADMIN = { userId: "platform-admin" } as const;
const AT = "2026-10-01T00:00:00.000Z";
const note = (extra: Record<string, unknown> = {}) => ({ scope: "user" as const, ...ADA, content: "ada wants refunds by card", tags: [] as string[], importance: 0.5, ...extra });
const VALUES: ReadonlyArray<readonly [string, (s: string) => unknown]> = [
  ["new String(s)", (s) => new String(s)],
  ["[s]", (s) => [s]],
  ["{ toJSON: () => s }", (s) => ({ toJSON: () => s })]
];
const REPAIR = "Repair the record in the store it was exported from with omega memory repair-tenant-ids (or repairMemoryHeldTenantIds), then export again.";
const refused = (call: "restoreSnapshot" | "importPortableState", label: string, index = 0) =>
  `${call} keeps a record's ${label} only as a primitive (a string), so it ${call === "restoreSnapshot" ? "restored" : "imported"} nothing: record ${index}'s ${label} is not one; it was given an object. ${REPAIR}`;
const POSITIONS = memory.MEMORY_RECORD_METADATA_ID_POSITIONS;
const at = (keys: readonly string[], value: unknown): Record<string, unknown> => keys.reduceRight<unknown>((inner, key) => key === "[]" ? [inner] : ({ [key]: inner }), value) as Record<string, unknown>;
/** Each metadata id position, with a bad value there: the whole position (a non-array value only), and a list position's first entry. */
function badMetadata(bad: (s: string) => unknown): Array<readonly [label: string, metadata: Record<string, unknown>]> {
  return POSITIONS.flatMap((position) => {
    const label = `metadata${position.path.map((key) => key === "[]" ? "[0]" : `.${key}`).join("")}`;
    const whole = bad("mem-other");
    return [
      ...(position.list === true && Array.isArray(whole) ? [] : [[label, at(position.path, whole)] as const]),
      ...(position.list === true ? [[`${label}[0]`, at(position.path, [bad("mem-other")])] as const] : [])
    ];
  });
}
async function caught(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}
async function seeded(kind: "in-memory" | "file", mode: Mode): Promise<InMemoryMemoryStore | FileMemoryStore> {
  const store = kind === "file" ? new FileMemoryStore(await scratchFile(), { ...NO_LEGS, tenancy: mode }) : new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
  await store.put(note(), { actor: ADMIN });
  return store;
}
const records = async (store: InMemoryMemoryStore | FileMemoryStore) => JSON.stringify(await store.list(undefined, { allTenants: true }));

describe.each(MODES)("%s: (3) a restore and an import check a bundle record's metadata ids", (mode: Mode) => {
  it.each(["in-memory", "file"] as const)("%s: a restore refuses each metadata id position that is not a primitive, naming omega memory repair-tenant-ids, with its one snapshot.restore entry", async (kind) => {
    const store = await seeded(kind, mode);
    const bundle = await store.exportSnapshot();
    let cells = 0;
    for (const [valueLabel, bad] of VALUES) {
      for (const [label, metadata] of badMetadata(bad)) {
        const before = await records(store);
        const operations = (await store.listOperations()).length;
        const tampered = { ...bundle, records: [{ ...bundle.records[0]!, metadata }] } as unknown as MemorySnapshotBundle;
        const error = await caught(() => store.restoreSnapshot(tampered, { allowFingerprintMismatch: true, actor: ADMIN }));
        expect(error, `${label} = ${valueLabel}`).toBeInstanceOf(TypeError);
        expect((error as Error).message, `${label} = ${valueLabel}`).toBe(refused("restoreSnapshot", label));
        expect(await records(store), `${label} = ${valueLabel}: nothing restored`).toBe(before);
        const added = (await store.listOperations()).slice(operations);
        expect(added.map((entry) => [entry.kind, entry.actorUserId, (entry.metadata?.["restoreRefused"] as { field?: string; record?: number } | undefined)?.field]), `${label} = ${valueLabel}: exactly its one refusal entry`).toEqual([["snapshot.restore", "platform-admin", label]]);
        cells += 1;
      }
    }
    // Each scalar has three refused values. Each list also has three refused entries,
    // but [s] at the whole-list position is a valid primitive list, not a refusal.
    const lists = POSITIONS.filter((position) => position.list === true).length;
    expect(cells).toBe(VALUES.length * (POSITIONS.length + lists) - lists);
  });

  it.each(["in-memory", "file"] as const)("%s: a portable import refuses each the same way and appends nothing", async (kind) => {
    const store = await seeded(kind, mode);
    const record = { ...note(), id: "mem-imported", createdAt: AT, updatedAt: AT };
    for (const [valueLabel, bad] of VALUES) {
      for (const [label, metadata] of badMetadata(bad)) {
        const before = JSON.stringify([await store.list(undefined, { allTenants: true }), await store.listOperations()]);
        const error = await caught(() => store.importPortableState({ records: [{ ...record, metadata } as never], blocks: [], links: [], operations: [] }));
        expect(error, `${label} = ${valueLabel}`).toBeInstanceOf(TypeError);
        expect((error as Error).message, `${label} = ${valueLabel}`).toBe(refused("importPortableState", label));
        expect(JSON.stringify([await store.list(undefined, { allTenants: true }), await store.listOperations()]), `${label} = ${valueLabel}: nothing appended`).toBe(before);
      }
    }
    await store.importPortableState({ records: [{ ...record, metadata: { supersedes: ["mem-other"] } } as never], blocks: [], links: [], operations: [] });
    expect((await store.list(undefined, { allTenants: true })).find((held) => held.id === "mem-imported")?.metadata).toEqual({ supersedes: ["mem-other"] });
  });

  it("a boxed supersedes id is refused by a restore, so recall is the same before and after the export's JSON round trip", async () => {
    const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
    const tea = await store.put(note({ content: "ada likes tea" }));
    const coffee = await store.put(note({ content: "ada likes coffee" }));
    const query = { text: "what does ada like", scopes: ["user" as const], ...ADA, limit: 10 };
    const recall = async (target: InMemoryMemoryStore) => (await target.search(query)).map((hit) => hit.record.content).sort();
    const bundle = await store.exportSnapshot();
    const boxed = { ...bundle, records: bundle.records.map((record) => (record.id === coffee.id ? { ...record, metadata: { supersedes: [new String(tea.id)] } } : record)) } as unknown as MemorySnapshotBundle;
    const fresh = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
    const index = bundle.records.findIndex((record) => record.id === coffee.id);
    expect(await caught(() => fresh.restoreSnapshot(boxed, { allowFingerprintMismatch: true, actor: ADMIN })), "the in-process bundle").toMatchObject({ name: "TypeError", message: refused("restoreSnapshot", "metadata.supersedes[0]", index) });
    expect(await fresh.list(undefined, { allTenants: true })).toEqual([]);
    const before = await recall(store);
    await fresh.restoreSnapshot(JSON.parse(JSON.stringify(bundle)) as MemorySnapshotBundle, { actor: ADMIN });
    expect(await recall(fresh), "recall is the same after the round trip").toEqual(before);
    expect(before).toEqual(["ada likes coffee", "ada likes tea"]);
  });

  it.each(["in-memory", "file"] as const)("%s: an honest export taken at the release base (e32fc3759) restores byte-identical, and imports", async (kind) => {
    const text = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "testdata", "memory-export-e32fc3759.json"), "utf8");
    const fixture = JSON.parse(text) as MemorySnapshotBundle;
    // This immutable release-base export predates conversation source/fact metadata and the bounded index's metadata.sessionId.
    // Keep its fourteen-position coverage; the modern round trip below covers the seven additions.
    const legacyPositions = POSITIONS.filter((position) => position.path[0] !== "source" && position.path[0] !== "fact" && position.path[0] !== "sessionId");
    expect(legacyPositions).toHaveLength(14);
    const held = JSON.stringify(fixture.records.map((record) => record.metadata ?? {}));
    for (const position of legacyPositions) expect(held, position.path.join(".")).toContain(`"${position.path.at(-1)}":`);
    for (const replaceOperations of [false, true]) {
      const store = kind === "file" ? new FileMemoryStore(await scratchFile(), { ...NO_LEGS, tenancy: mode }) : new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
      await store.restoreSnapshot(JSON.parse(text) as MemorySnapshotBundle, { replaceOperations, actor: ADMIN, allowOrgRehome: true }); // an unsealed release-base bundle places its orgs only with the administrator's own allowOrgRehome (S8b)
      const again = await store.exportSnapshot();
      for (const list of ["records", "blocks", "links"] as const) expect(JSON.stringify(again[list]), `${list} replaceOperations=${replaceOperations}`).toBe(JSON.stringify(fixture[list]));
      if (replaceOperations) expect(JSON.stringify(again.operations.slice(0, fixture.operations.length)), "the log").toBe(JSON.stringify(fixture.operations));
    }
    const imported = kind === "file" ? new FileMemoryStore(await scratchFile(), { ...NO_LEGS, tenancy: mode }) : new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
    await imported.importPortableState({ records: fixture.records, blocks: fixture.blocks, links: fixture.links, operations: fixture.operations });
    expect(JSON.stringify((await imported.exportSnapshot()).records)).toBe(JSON.stringify(fixture.records));
  });

  it.each(["in-memory", "file"] as const)("%s: conversation metadata survives put, JSON export, restore and portable import byte-identically", async (kind) => {
    expect(POSITIONS.filter((position) => position.path[0] === "source" || position.path[0] === "fact" || position.path[0] === "sessionId").map((position) => position.path.join("."))).toEqual([
      "source.sessionId", "source.speaker", "fact.sourceRecordIds", "fact.sourceSpans.[].recordId", "fact.eventTime.sourceRecordId",
      "fact.validity.supersededBy", "sessionId"
    ]);
    const source = await seeded(kind, mode);
    const raw = (await source.list(undefined, { allTenants: true }))[0]!;
    const metadata = {
      sessionId: "source-session",
      source: { sessionId: "source-session", speaker: "Ada", timestamp: AT },
      fact: { version: "conversation-fact/v1", sourceRecordIds: [raw.id, "raw-other"],
        sourceSpans: [{ recordId: raw.id, start: 0, end: 3, quote: "ada" }, { recordId: "raw-other" }],
        eventTime: { sourceRecordId: raw.id, value: "2026-10-01", granularity: "day" },
        validity: { version: "conversation-fact-validity/v1", basis: "source-reported", validFrom: AT,
          validTo: "2026-10-02T00:00:00.000Z", supersededBy: "fact-successor", closureReason: "update" } }
    };
    const fact = await source.put(note({ metadata }));
    expect(fact.metadata).toEqual(metadata);
    const bundle = JSON.parse(JSON.stringify(await source.exportSnapshot())) as MemorySnapshotBundle;
    for (const method of ["restore", "import"] as const) {
      const target = kind === "file" ? new FileMemoryStore(await scratchFile(), { ...NO_LEGS, tenancy: mode }) : new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
      if (method === "restore") await target.restoreSnapshot(bundle, { replaceOperations: true, actor: ADMIN });
      else await target.importPortableState(bundle);
      expect(JSON.stringify((await target.exportSnapshot()).records), method).toBe(JSON.stringify(bundle.records));
      expect((await target.list(undefined, { allTenants: true })).find((record) => record.id === fact.id)?.metadata, method).toEqual(metadata);
    }
  });

  it("the repair lists and rewrites a held metadata id; the store's export then restores", async () => {
    const file = await scratchFile();
    const record = { ...note(), id: "mem-held-meta", createdAt: AT, updatedAt: AT, metadata: { supersedes: [["mem-a"]], provenance: { protocol: "omega-memory-provenance/v1", source: "unknown", writtenAt: AT, writerAgentId: ["a1"] }, via: "chat" } };
    writeFileSync(file, `${JSON.stringify({ version: 2, records: [record, { ...note(), id: "mem-a", createdAt: AT, updatedAt: AT }], blocks: [], links: [], operations: [] }, null, 2)}\n`);
    const store = new FileMemoryStore(file, { ...NO_LEGS, tenancy: mode, migratePlaintext: true });
    const exported = await store.exportSnapshot();
    expect(await caught(() => new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode }).restoreSnapshot(JSON.parse(JSON.stringify(exported)) as MemorySnapshotBundle, { actor: ADMIN }))).toMatchObject({ name: "TypeError", message: refused("restoreSnapshot", "metadata.supersedes[0]") });
    const dry = await memory.repairMemoryHeldTenantIds(store);
    expect(dry.held).toEqual([{ id: "mem-held-meta", scope: "user", fields: [{ field: "metadata.supersedes[0]", held: '["mem-a"]' }, { field: "metadata.provenance.writerAgentId", held: '["a1"]' }] }]);
    expect(await caught(() => memory.repairMemoryHeldTenantIds(store, { rewrites: { "mem-held-meta": { "metadata.supersedes[0]": "mem-a" } }, apply: true, actor: ADMIN }))).toMatchObject({
      name: "TypeError",
      message: "rewriteHeldTenantIds: record mem-held-meta also holds metadata.provenance.writerAgentId as a value that is not a primitive; name a target for each held field. Nothing was written."
    });
    expect(await caught(() => memory.repairMemoryHeldTenantIds(store, { rewrites: { "mem-held-meta": { "metadata.via": "chat" } as never }, apply: true, actor: ADMIN }))).toMatchObject({
      name: "TypeError",
      message: "rewriteHeldTenantIds rewrites a record's scope or tenant ids (scope, orgId, ownerId, workspaceId, agentId, sessionId) and the metadata ids memory code reads (metadata.supersedes[0] and the rest of MEMORY_RECORD_METADATA_ID_POSITIONS) only, not metadata.via; nothing was written."
    });
    const applied = await memory.repairMemoryHeldTenantIds(store, { rewrites: { "mem-held-meta": { "metadata.supersedes[0]": "mem-a", "metadata.provenance.writerAgentId": "a1" } }, apply: true, actor: ADMIN });
    expect(applied.rewritten.map((item) => [item.id, item.audit, item.changes])).toEqual([["mem-held-meta", "operation-log", [{ field: "metadata.supersedes[0]", held: '["mem-a"]', to: "mem-a" }, { field: "metadata.provenance.writerAgentId", held: '["a1"]', to: "a1" }]]]);
    const repaired = (await store.list(undefined, { allTenants: true })).find((held) => held.id === "mem-held-meta")!;
    expect(repaired.metadata).toEqual({ supersedes: ["mem-a"], provenance: { protocol: "omega-memory-provenance/v1", source: "unknown", writtenAt: AT, writerAgentId: "a1" }, via: "chat" });
    expect((await store.listOperations({ memoryId: "mem-held-meta" })).map((entry) => [entry.kind, entry.actorUserId])).toEqual([["record.put", "platform-admin"]]);
    expect((await memory.repairMemoryHeldTenantIds(store)).held).toEqual([]);
    const restored = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
    await restored.restoreSnapshot(JSON.parse(JSON.stringify(await store.exportSnapshot())) as MemorySnapshotBundle, { actor: ADMIN });
    expect((await restored.list(undefined, { allTenants: true })).map((held) => held.id).sort()).toEqual(["mem-a", "mem-held-meta"]);
  });
});

describe("(4) a metadata value that is not an id is the caller's JSON data", () => {
  it("put and an import refuse a Date (JSON would change it); a boxed String is stored as its primitive; a restore writes an in-process bundle's Date as its ISO string", async () => {
    const stores_md = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "docs", "public-docs", "memory", "stores.md"), "utf8");
    expect(stores_md, "memory/stores says so").toContain(
      "A record's `metadata` is your JSON data, checked the same way and no deeper. `put` and a portable import refuse a value JSON would change: a `Date` gets `metadata.when defines toJSON, so what is stored is not the value passed`, so store its ISO string. A boxed `String`, `Number` or `Boolean` passes, and a file, a database or an export keeps the primitive it holds.\n\nA restore writes a bundle record's metadata as JSON does, so a `Date` in a bundle built in process becomes its ISO string."
    );
    const when = new Date(AT);
    const message = "Refusing to store a memory record the read path would reject (metadata.when defines toJSON, so what is stored is not the value passed).";
    const file = await scratchFile();
    const stores = [new InMemoryMemoryStore(NO_LEGS), new FileMemoryStore(file, NO_LEGS)];
    for (const store of stores) {
      expect(await caught(() => store.put(note({ metadata: { when } }))), "put").toMatchObject({ message: expect.stringContaining(message) });
      expect(await caught(() => store.importPortableState({ records: [{ ...note({ metadata: { when } }), id: "mem-date", createdAt: AT, updatedAt: AT } as never], blocks: [], links: [], operations: [] })), "import").toMatchObject({ message: expect.stringContaining(message) });
      await store.put(note({ metadata: { via: new String("chat") } }));
    }
    expect((await stores[0]!.exportSnapshot()).records[0]!.metadata, "the in-memory store's export").toEqual({ via: "chat" });
    expect((await new FileMemoryStore(file, NO_LEGS).list(undefined, { allTenants: true }))[0]!.metadata, "the file, reopened").toEqual({ via: "chat" });
    const source = new InMemoryMemoryStore(NO_LEGS);
    const honest = await source.put(note());
    const bundle = await source.exportSnapshot();
    const restored = new InMemoryMemoryStore(NO_LEGS);
    await restored.restoreSnapshot({ ...bundle, records: [{ ...honest, metadata: { when } }] } as never, { allowFingerprintMismatch: true, actor: ADMIN, allowOrgRehome: true });
    expect((await restored.list(undefined, { allTenants: true }))[0]!.metadata).toEqual({ when: AT });
  });
});
