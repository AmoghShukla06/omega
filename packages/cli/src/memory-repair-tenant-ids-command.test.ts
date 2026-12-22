/**
 * `omega memory repair-tenant-ids` (S4c round 2): the administrator's review and repair of the records a store holds with a
 * scope or tenant id that is not a primitive (an `orgId` of `["acme"]`, as a single-org `put` of a `JSON.parse`d body wrote
 * before S4c). A dry run by default: it lists them and writes nothing, on a JSON memory file and on a SQLite memory database
 * (opened read-only), the file's sha256 unchanged. `--set <memoryId>.<field>=<value>` names each held field's target;
 * `--apply --actor <userId>` rewrites each named record through the boundary, one `record.put` entry per record whose
 * `metadata.tenantIdRepair` names what it held and what it became. A bad `--set` writes nothing.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, MemoryFileCipher, SqliteMemoryStore } from "@omega/core";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";
import { buildEmbodimentProfile } from "./code-worker-embodiment.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratch(name: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-repair-tenant-ids-"));
  dirs.push(dir);
  return path.join(dir, name);
}
function captureIo(): { io: MemoryCommandIo; out: () => string; err: () => string } {
  const chunks: string[] = [];
  const errChunks: string[] = [];
  return {
    io: {
      stdout: { write: (chunk: string) => chunks.push(chunk) },
      stderr: { write: (chunk: string) => errChunks.push(chunk) },
      stdin: (async function* () {})()
    },
    out: () => chunks.join(""),
    err: () => errChunks.join("")
  };
}
/** One run: its exit code and output, or the message it threw (`code` -1), so every expectation below is an assertion. */
async function repair(args: string[]): Promise<{ code: number; text: string; err: string }> {
  const { io, out, err } = captureIo();
  try {
    return { code: await memoryCommand(["repair-tenant-ids", ...args], io), text: out(), err: err() };
  } catch (error) {
    return { code: -1, text: error instanceof Error ? error.message : String(error), err: "" };
  }
}
const refused = async (args: string[], pattern: RegExp) => {
  const run = await repair(args);
  expect(run.code, args.join(" ")).toBe(-1);
  expect(run.text, args.join(" ")).toMatch(pattern);
};
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const AT = "2026-10-01T00:00:00.000Z";
const held = (id: string, extra: Record<string, unknown>) => ({ id, scope: "user", ownerId: "ada", content: `ada wants refunds by card (${id})`, tags: [], importance: 0.5, createdAt: AT, updatedAt: AT, ...extra });

/** A document the default (sealed) file store reads: sealed with the key the store finds beside the file. */
async function writeSealedDocument(file: string, records: readonly object[]): Promise<void> {
  const clear = `${JSON.stringify({ version: 2, records, blocks: [], links: [], operations: [] }, null, 2)}\n`;
  writeFileSync(file, await new MemoryFileCipher(file).seal(clear));
}

async function jsonStore(): Promise<string> {
  const file = await scratch("memory.json");
  const records = [held("mem-honest", { orgId: "acme" }), held("mem-held-org", { orgId: ["acme"] }), held("mem-held-two", { orgId: ["acme"], agentId: { name: "bot" } })];
  await writeSealedDocument(file, records);
  return file;
}
async function sqliteStore(): Promise<string> {
  const file = await scratch("memory.db");
  const store = await SqliteMemoryStore.open(file);
  await store.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "honest", tags: [], importance: 0.5 });
  const row = held("mem-held-org", { orgId: ["acme"] });
  (store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db
    .prepare("INSERT INTO omega_memory (id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id, content, tags_json, importance, created_at, updated_at, metadata_json, record_json) VALUES (?, NULL, 'user', 'ada', 'acme', NULL, NULL, NULL, ?, '[]', 0.5, ?, ?, NULL, ?)")
    .run(row.id, row.content, AT, AT, JSON.stringify(row));
  store.close();
  return file;
}

describe("omega memory repair-tenant-ids: a JSON memory file", () => {
  it("the dry run lists each held record and its fields and writes nothing", async () => {
    const file = await jsonStore();
    const before = sha(file);
    const { code, text } = await repair(["--store", file]);
    expect(code).toBe(0);
    expect(text).toContain("2 records in");
    expect(text).toContain("dry run, nothing was written");
    expect(text).toContain('mem-held-org  scope user  orgId ["acme"]');
    expect(text).toContain('mem-held-two  scope user  orgId ["acme"]  agentId {"name":"bot"}');
    const json = JSON.parse((await repair(["--store", file, "--json"])).text) as { dryRun: boolean; held: Array<{ id: string }> };
    expect([json.dryRun, json.held.map((record) => record.id)]).toEqual([true, ["mem-held-org", "mem-held-two"]]);
    expect(sha(file), "nothing was written").toBe(before);
  });

  it("--set without --apply prints the plan and writes nothing; --apply needs --actor and a --set; a bad --set writes nothing", async () => {
    const file = await jsonStore();
    const before = sha(file);
    const plan = await repair(["--store", file, "--set", "mem-held-org.orgId=acme"]);
    expect(plan.text).toContain('would rewrite mem-held-org: orgId ["acme"] -> "acme"');
    await refused(["--store", file, "--set", "mem-held-org.orgId=acme", "--apply"], /--apply needs --actor <userId>/);
    await refused(["--store", file, "--apply", "--actor", "root"], /--apply rewrites the records --set names/);
    await refused(["--store", file, "--set", "mem-held-two.orgId=acme", "--apply", "--actor", "root"], /record mem-held-two also holds agentId/);
    await refused(["--store", file, "--set", "mem-held-org.ownerId=bob", "--set", "mem-held-org.orgId=acme", "--apply", "--actor", "root"], /rewrites only the held fields of record mem-held-org \(orgId\), not ownerId/);
    await refused(["--store", file, "--set", "nodot=acme"], /--set takes <memoryId>\.<field>=<value>/);
    await refused(["--store", file, "--set", "mem-held-org.orgId="], /as a non-empty string/);
    expect(sha(file), "nothing was written").toBe(before);
  });

  it("--apply --actor rewrites each named record in place, one record.put entry per record; the next dry run finds none", async () => {
    const file = await jsonStore();
    const { text } = await repair(["--store", file, "--set", "mem-held-org.orgId=acme", "--set", "mem-held-two.orgId=acme", "--set", "mem-held-two.agentId=bot", "--apply", "--actor", "platform-admin"]);
    expect(text).toContain('rewrote mem-held-org: orgId ["acme"] -> "acme" (record.put entry logged)');
    const store = new FileMemoryStore(file);
    const entries = (await store.listOperations()).filter((entry) => entry.kind === "record.put");
    expect(entries.map((entry) => [entry.memoryId, entry.actorUserId, entry.metadata])).toEqual([
      ["mem-held-org", "platform-admin", { tenantIdRepair: { fields: [{ field: "orgId", held: '["acme"]', to: "acme" }] } }],
      ["mem-held-two", "platform-admin", { tenantIdRepair: { fields: [{ field: "orgId", held: '["acme"]', to: "acme" }, { field: "agentId", held: '{"name":"bot"}', to: "bot" }] } }]
    ]);
    expect((await store.list(undefined, { identity: { ownerId: "ada", orgId: "acme" } })).map((record) => record.id).sort()).toEqual(["mem-held-org", "mem-held-two", "mem-honest"]);
    expect((await repair(["--store", file])).text).toContain("0 records in");
  });

  it("refuses a path with no store, an unknown flag, and two different --store values, before it reads", async () => {
    const file = await scratch("absent.json");
    await refused(["--store", file], /no memory store at/);
    const unknownFlag = await repair(["--store", file, "--tenancy", "multi-tenant"]);
    expect(unknownFlag.code).toBe(2);
    expect(unknownFlag.err).toContain("omega memory repair-tenant-ids: unknown flag --tenancy.");
    expect(unknownFlag.text).toBe("");
    await refused(["--store", file, "--store", `${file}.other`], /reads one --store/);
  });
});

describe("omega memory repair-tenant-ids: a SQLite memory database", () => {
  it("the dry run reads it read-only and writes nothing; --apply rewrites the row and logs one record.put entry", async () => {
    const file = await sqliteStore();
    const before = sha(file);
    const dry = await repair(["--store", file]);
    expect(dry.text).toContain("1 record in");
    expect(dry.text).toContain("(sqlite)");
    expect(sha(file), "the dry run wrote nothing").toBe(before);
    const applied = await repair(["--store", file, "--set", "mem-held-org.orgId=acme", "--apply", "--actor", "platform-admin"]);
    expect(applied.text).toContain('rewrote mem-held-org: orgId ["acme"] -> "acme"');
    const store = await SqliteMemoryStore.open(file);
    expect((await store.listOperations({ memoryId: "mem-held-org" })).map((entry) => [entry.kind, entry.actorUserId])).toEqual([["record.put", "platform-admin"]]);
    expect((await store.list(undefined, { identity: { ownerId: "ada", orgId: "acme" } })).map((record) => record.id)).toContain("mem-held-org");
    store.close();
  });
});

// S4c polish: the command DOES list a held row of a core SQLite database, one the store cannot load
// included, and its --apply refuses such a row; the docs say so exactly. These tests pin the documented sentences.
const CLI_OPTIONS = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "docs", "public-docs", "memory", "cli-options.md"), "utf8");
const DOCUMENTED = {
  json: "A JSON file is read as `FileMemoryStore` reads it. A record there with a held `scope` or `workspaceId` is one the file store cannot load, so the command does not list it and prints nothing about it; `loadReport().unreadable` names it.",
  sqlite:
    "A SQLite database is read row by row, each row's `record_json` as written, so the dry run lists every held row. That includes a row the store cannot load (a held `workspaceId`) and one whose held `scope` the store reads from its column.",
  apply:
    "With `--apply`, the command reads the records through `SqliteMemoryStore`, so a `--set` naming such a row refuses the whole batch and writes nothing. A held `workspaceId` gets `rewriteHeldTenantIds: there is no record <memoryId>; nothing was written.` and a held `scope` gets `rewriteHeldTenantIds: record <memoryId> holds no scope, tenant id or metadata id that is not a primitive, so there is nothing to repair; nothing was written.` Repair such a row in the file or the database by hand."
} as const;
/** A core SQLite database holding an honest record and three held rows, their record_json written as an older release left them. */
async function sqliteHeldRows(): Promise<string> {
  const file = await scratch("memory.db");
  const store = await SqliteMemoryStore.open(file);
  await store.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "honest", tags: [], importance: 0.5 });
  const insert = (store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db.prepare(
    "INSERT INTO omega_memory (id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id, content, tags_json, importance, created_at, updated_at, metadata_json, record_json) VALUES (?, NULL, 'user', 'ada', 'acme', NULL, NULL, NULL, ?, '[]', 0.5, ?, ?, NULL, ?)"
  );
  for (const row of [held("mem-h-org", { orgId: ["acme"] }), held("mem-h-ws", { orgId: "acme", workspaceId: ["w1"] }), held("mem-h-scope", { orgId: "acme", scope: ["user"] })]) insert.run(row.id, row.content, AT, AT, JSON.stringify(row));
  store.close();
  return file;
}

describe("omega memory repair-tenant-ids: what it lists, and the docs' exact sentences (polish, ruling 117(1))", () => {
  it("a SQLite database: the dry run lists every held row, one the store cannot load included; --apply naming such a row refuses the whole batch and writes nothing", async () => {
    expect(CLI_OPTIONS, "memory/cli-options.md says so").toContain(DOCUMENTED.sqlite);
    expect(CLI_OPTIONS, "memory/cli-options.md says so").toContain(DOCUMENTED.apply);
    const file = await sqliteHeldRows();
    const before = sha(file);
    const dry = await repair(["--store", file]);
    expect(dry.code).toBe(0);
    expect(dry.text).toContain("3 records in");
    expect(dry.text).toContain('  mem-h-org  scope user  orgId ["acme"]\n');
    expect(dry.text).toContain('  mem-h-ws  scope user  workspaceId ["w1"]\n');
    expect(dry.text).toContain('  mem-h-scope  scope ["user"]  scope ["user"]\n');
    expect(sha(file), "the dry run wrote nothing").toBe(before);
    await refused(["--store", file, "--set", "mem-h-ws.workspaceId=w1", "--set", "mem-h-org.orgId=acme", "--apply", "--actor", "platform-admin"], /^rewriteHeldTenantIds: there is no record mem-h-ws; nothing was written\.$/);
    await refused(["--store", file, "--set", "mem-h-scope.scope=user", "--apply", "--actor", "platform-admin"], /^rewriteHeldTenantIds: record mem-h-scope holds no scope, tenant id or metadata id that is not a primitive, so there is nothing to repair; nothing was written\.$/);
    const store = await SqliteMemoryStore.open(file);
    const rows = (store as unknown as { db: { prepare(sql: string): { all(): Array<{ id: string; record_json: string }> } } }).db.prepare("SELECT id, record_json FROM omega_memory ORDER BY id").all();
    expect(JSON.parse(rows.find((row) => row.id === "mem-h-org")!.record_json).orgId, "the batch wrote nothing").toEqual(["acme"]);
    expect(await store.listOperations({ memoryId: "mem-h-org" })).toEqual([]);
    store.close();
  });

  it("a JSON file: a record the file store cannot load is not listed, and loadReport names it", async () => {
    expect(CLI_OPTIONS, "memory/cli-options.md says so").toContain(DOCUMENTED.json);
    const file = await scratch("memory.json");
    const records = [held("mem-honest", { orgId: "acme" }), held("mem-held-org", { orgId: ["acme"] }), held("mem-held-ws", { orgId: "acme", workspaceId: ["w1"] }), held("mem-held-scope", { orgId: "acme", scope: ["user"] })];
    await writeSealedDocument(file, records);
    const dry = await repair(["--store", file]);
    expect(dry.text).toContain("1 record in");
    expect(dry.text).toContain('  mem-held-org  scope user  orgId ["acme"]');
    expect(dry.text).not.toContain("mem-held-ws");
    expect(dry.text).not.toContain("mem-held-scope");
    const store = new FileMemoryStore(file);
    await store.list(undefined, { allTenants: true });
    expect(store.loadReport()?.unreadable.map((entry) => entry.id)).toEqual(["mem-held-ws", "mem-held-scope"]);
  });

  it("a held metadata id (polish, ruling 117(3)): the dry run lists it by label, and --set <memoryId>.metadata.<position>= with --apply rewrites it", async () => {
    const file = await scratch("memory.json");
    const records = [held("mem-a", { orgId: "acme" }), held("mem-held-meta", { orgId: "acme", metadata: { supersedes: [["mem-a"]] } })];
    await writeSealedDocument(file, records);
    const dry = await repair(["--store", file]);
    expect(dry.text).toContain("1 record in");
    expect(dry.text).toContain("holds a scope, tenant id or metadata id that is not a primitive; dry run, nothing was written.");
    expect(dry.text).toContain('  mem-held-meta  scope user  metadata.supersedes[0] ["mem-a"]');
    const applied = await repair(["--store", file, "--set", "mem-held-meta.metadata.supersedes[0]=mem-a", "--apply", "--actor", "platform-admin"]);
    expect(applied.text).toContain('rewrote mem-held-meta: metadata.supersedes[0] ["mem-a"] -> "mem-a" (record.put entry logged)');
    const store = new FileMemoryStore(file);
    expect((await store.list(undefined, { allTenants: true })).find((record) => record.id === "mem-held-meta")?.metadata).toEqual({ supersedes: ["mem-a"] });
    expect((await repair(["--store", file])).text).toContain("0 records in");
  });
});

describe("the CLI's embodiment adapter: delete takes its id, and put and delete their actor, through the one boundary (S4c rounds 2 and 3)", () => {
  it.each(["single-org", "multi-tenant"] as const)("%s: a record id that is not a primitive is refused before the brain is read", async (tenancy) => {
    const store = buildEmbodimentProfile(["--embodiment"], { tenancy })!.memoryStoreAdapter;
    const brain = (store as unknown as { brain: Record<string, (...args: unknown[]) => unknown> }).brain;
    let reads = 0;
    for (const method of ["list", "forget"]) {
      const original = brain[method]!.bind(brain);
      brain[method] = (...args: unknown[]) => {
        reads += 1;
        return original(...args);
      };
    }
    for (const bad of [new String("mem-1"), ["mem-1"], { toJSON: () => "mem-1" }]) {
      const error = await store.delete(bad as unknown as string, { identity: { ownerId: "ada", orgId: "acme" } }).then(() => undefined, (refusal: unknown) => refusal);
      expect(error).toMatchObject(tenancy === "multi-tenant" ? { name: "MemoryScopeError", operation: "delete" } : { name: "TypeError", message: "A memory delete compares the delete's id as a string; it was given an object." });
    }
    expect(reads).toBe(0);
  });

  it.each(["single-org", "multi-tenant"] as const)("%s: round 3, a put or delete whose actor's agentId or userId is not a primitive is refused before the brain is read or written", async (tenancy) => {
    const store = buildEmbodimentProfile(["--embodiment"], { tenancy })!.memoryStoreAdapter;
    const brain = (store as unknown as { brain: Record<string, (...args: unknown[]) => unknown> }).brain;
    let reached = 0;
    for (const method of ["list", "forget", "write"]) {
      const original = brain[method]!.bind(brain);
      brain[method] = (...args: unknown[]) => {
        reached += 1;
        return original(...args);
      };
    }
    const record = { scope: "user" as const, ownerId: "ada", orgId: "acme", content: "ada wants refunds by card", tags: [], importance: 0.5 };
    // Polish: a primitive that is not a non-empty string too.
    const values: ReadonlyArray<readonly [unknown, string]> = [[new String("a1"), "an object"], [["a1"], "an object"], [{ toJSON: () => "a1" }, "an object"], [5, "a number"], [null, "null"], [true, "a boolean"], [5n, "a bigint"], [Symbol("a1"), "a symbol"], ["", "an empty string"]];
    const message = (call: string, field: string, given: string) => (given === "an empty string" ? `A memory ${call} compares its actor.${field} as a non-empty string; it was given an empty string.` : `A memory ${call} compares its actor.${field} as a string; it was given ${given}.`);
    for (const [bad, given] of values) {
      for (const field of ["agentId", "userId"] as const) {
        const actor = { [field]: bad } as never;
        const put = await store.put(record, { actor }).then(() => undefined, (refusal: unknown) => refusal);
        expect(put).toMatchObject({ name: "TypeError", message: message("put", field, given) });
        const del = await store.delete("mem-1", { identity: { ownerId: "ada", orgId: "acme" }, actor }).then(() => undefined, (refusal: unknown) => refusal);
        expect(del).toMatchObject({ name: "TypeError", message: message("delete", field, given) });
      }
    }
    expect(reached).toBe(0);
  });
});
