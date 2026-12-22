import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore,
  verifiablyDeleteMemory,
  type MemoryOperation,
  type MemorySnapshotBundle,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.8h (review #18314 R-9), adversarial verify of the restore fix: the restore reduces only what it lands itself (its own
// snapshot.restore row and a listed id's own entries it carries in). (a) another organization's rows, and a row of the erased id whose
// organization is unproven, that the store held before the restore stay byte-identical and are counted; another record's entry the restore
// carries in stays as the bundle holds it. (b) an honest restore round trip, then an erase, verifies true. (c) a SIGKILL after any commit of
// the restore leaves no erased text durable. Synthetic names (Ana of acme, Bo of globex); canaries ERASURE_CANARY_V38HV_*; no network.

const ADMIN = { userId: "platform-admin" } as const;
const ANA = { orgId: "acme", ownerId: "ana" } as const;
const ANA_TEXT = "Ana keeps ERASURE_CANARY_V38HV_ANA";
const BO_TEXT = "Bo keeps his own globex note BO_KEEPS_V38HV";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
type Db = {
  prepare(sql: string): { run(...args: unknown[]): unknown; all(...args: unknown[]): unknown[] };
};
const dbOf = (store: SqliteMemoryStore): Db => (store as unknown as { db: Db }).db;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function freshDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omega-v38h-r9v-"));
  dirs.push(dir);
  return dir;
}
async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir))
    if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}
const rawRows = (store: SqliteMemoryStore): Map<string, string> =>
  new Map(
    (
      dbOf(store).prepare("SELECT * FROM omega_memory_operations").all() as Array<
        Record<string, unknown>
      >
    ).map((row) => [String(row.id), JSON.stringify(row)]),
  );

describe("v3.8h R-9 verify (a): rows the store held before the restore, of another or an unproven organization, stay byte-identical and counted", () => {
  for (const replaceOperations of [false, true]) {
    it(`multi-tenant, replaceOperations ${replaceOperations}: Bo's globex rows citing Ana and an org-less legacy row of Ana's id are left whole; Bo's carried row lands as the bundle holds it`, async () => {
      const dir = await freshDir();
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
      const a1 = await store.put({
        scope: "user",
        ...ANA,
        content: ANA_TEXT,
        tags: [],
        importance: 0.5,
      });
      const bo = await store.put({
        scope: "user",
        orgId: "globex",
        ownerId: "bo",
        content: BO_TEXT,
        tags: [],
        importance: 0.5,
        metadata: { cites: { id: a1.id, content: ANA_TEXT, tags: ["cited"] } },
      });
      const receipt = await verifiablyDeleteMemory(
        createTenantScopedMemoryStore(store, ANA, { tenancy: "multi-tenant" }),
        a1.id,
        FAST,
      );
      expect(receipt.deleted).toBe(true);
      // a legacy row of Ana's id that names no organization (unproven): the erase guard leaves it, the restore must too
      dbOf(store)
        .prepare(
          "INSERT INTO omega_memory_operations (id, kind, created_at, memory_id, after_json) VALUES ('legacy-unproven', 'record.put', '2000-01-01T00:00:00.000Z', ?, ?)",
        )
        .run(
          a1.id,
          JSON.stringify({ id: a1.id, scope: "user", ownerId: "someone", content: ANA_TEXT }),
        );
      const held = rawRows(store);
      const boRows = [...held].filter(([, row]) => row.includes(BO_TEXT));
      expect(boRows.length, "fixture: Bo's globex row cites Ana's text").toBeGreaterThan(0);
      const bundle: MemorySnapshotBundle = clone(await store.exportSnapshot());
      const boOp = (bundle.operations ?? []).find(
        (op) => op.memoryId === bo.id && op.kind === "record.put",
      )!;
      const carriedBo: MemoryOperation = {
        ...clone(boOp),
        id: "memop_bo_carried",
        createdAt: "2001-01-01T00:00:00.000Z",
      }; // another record's entry the restore carries in
      await store.restoreSnapshot(
        { ...bundle, operations: [...(bundle.operations ?? []), carriedBo] },
        { actor: ADMIN, replaceOperations, allowFingerprintMismatch: true, allowOrgRehome: true },
      );
      const after = rawRows(store);
      if (!replaceOperations) {
        for (const [id, row] of boRows)
          expect(after.get(id), `Bo's row ${id} was written`).toBe(row);
        expect(after.get("legacy-unproven"), "the unproven row was written").toBe(
          held.get("legacy-unproven"),
        );
      } else {
        expect(
          JSON.parse(after.get("legacy-unproven") ?? "{}").after_json,
          "the unproven row was written",
        ).toBe(JSON.parse(held.get("legacy-unproven")!).after_json);
        for (const [id, row] of boRows)
          expect(
            JSON.parse(after.get(id) ?? "{}"),
            `Bo's re-landed row ${id} was written`,
          ).toMatchObject({
            before_json: JSON.parse(row).before_json,
            after_json: JSON.parse(row).after_json,
            metadata_json: JSON.parse(row).metadata_json,
          });
      }
      if (replaceOperations) {
        // only a replaceOperations restore lands the bundle's log
        const landedBo = (await store.listOperations(undefined, { allTenants: true })).find(
          (op) => op.id === "memop_bo_carried",
        );
        expect(landedBo, "Bo's carried entry").toBeDefined();
        expect(JSON.stringify(landedBo)).toBe(JSON.stringify(carriedBo)); // byte-identical as carried
      }
      const restoreRow = (await store.listOperations(undefined, { allTenants: true }))
        .filter((op) => op.kind === "snapshot.restore")
        .at(-1)!;
      expect(
        JSON.stringify(restoreRow.after ?? {}),
        "Bo's own text in the restore row's bundle copy",
      ).toContain(BO_TEXT);
      const again = await verifiablyDeleteMemory(
        createTenantScopedMemoryStore(store, ANA, { tenancy: "multi-tenant" }),
        a1.id,
        FAST,
      );
      expect(again.verified, "the held rows are counted").toBe(false);
      store.close();
    });
  }
});

describe("v3.8h R-9 verify (b): an honest restore round trip, then an erase, verifies true and leaves no text", () => {
  for (const replaceOperations of [false, true])
    for (const order of ["restore-then-erase", "erase-then-restore-own-export"] as const) {
      it(`default SQLite, ${order}, replaceOperations ${replaceOperations}`, async () => {
        const dir = await freshDir();
        const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
        const base = {
          scope: "agent" as const,
          kind: "semantic" as const,
          agentId: "a1",
          tags: [],
          importance: 0.5,
        };
        await store.put({ ...base, content: BO_TEXT });
        const ana = await store.put({ ...base, content: ANA_TEXT });
        if (order === "restore-then-erase") {
          await store.restoreSnapshot(clone(await store.exportSnapshot()), { replaceOperations });
          expect((await verifiablyDeleteMemory(store, ana.id, FAST)).verified).toBe(true);
        } else {
          expect((await verifiablyDeleteMemory(store, ana.id, FAST)).verified).toBe(true);
          await store.restoreSnapshot(clone(await store.exportSnapshot()), { replaceOperations });
          expect((await verifiablyDeleteMemory(store, ana.id, FAST)).verified).toBe(true);
        }
        expect(JSON.stringify(await store.listOperations({ limit: 10_000 }))).not.toContain(
          "ERASURE_CANARY_V38HV_ANA",
        );
        expect(JSON.stringify(await store.listOperations({ limit: 10_000 }))).toContain(
          "BO_KEEPS_V38HV",
        );
        store.close();
        expect(await filesContaining(dir, "ERASURE_CANARY_V38HV_ANA")).toEqual([]);
      });
    }
});

const CANARY = "ERASURE_CANARY_V38HV_CRASH";
const childScript = (replaceOperations: boolean) => `
  import { DatabaseSync } from "node:sqlite";
  const { SqliteMemoryStore } = await import(process.argv[1]);
  const { verifiablyDeleteMemory } = await import("@omega/memory");
  const [, , dbPath, killAt] = process.argv;
  const store = await SqliteMemoryStore.open(dbPath);
  const base = { scope: "agent", kind: "semantic", agentId: "a1", tags: [], importance: 0.5 };
  await store.put({ ...base, content: "Bo keeps a plain note" });
  const ana = await store.put({ ...base, content: "Ana keeps ${CANARY}" });
  const exported = JSON.parse(JSON.stringify(await store.exportSnapshot()));
  const backup = { ...exported, records: exported.records.filter((record) => record.id !== ana.id) };
  await verifiablyDeleteMemory(store, ana.id, { verifyAttempts: 1, verifyRetryDelayMs: 0 });
  let commits = 0;
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (/^\\s*COMMIT/i.test(String(sql)) && ++commits === Number(killAt)) process.kill(process.pid, "SIGKILL");
    return result;
  };
  await store.restoreSnapshot(backup, { replaceOperations: ${replaceOperations}, allowFingerprintMismatch: true });
  DatabaseSync.prototype.exec = exec;
  process.stdout.write("RESTORED " + commits + "\\n");
  store.close();
`;
async function runChild(
  replaceOperations: boolean,
  killAt: number,
  dbPath: string,
): Promise<{ signal: string | null; code: number | null; stderr: string }> {
  const here = dirname(fileURLToPath(import.meta.url));
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      childScript(replaceOperations),
      join(here, "..", "dist", "index.js"),
      dbPath,
      String(killAt),
    ],
    { stdio: ["ignore", "pipe", "pipe"], cwd: join(here, "..") },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  child.stdout.resume();
  return new Promise((resolve) =>
    child.on("exit", (code, signal) => resolve({ signal, code, stderr })),
  );
}

describe("v3.8h R-9 verify (c): a SIGKILL after any commit of the restore leaves no erased text durable (a live erase, then a log backup)", () => {
  for (const replaceOperations of [false, true]) {
    it(`replaceOperations ${replaceOperations}`, { timeout: 180_000 }, async () => {
      const root = await freshDir();
      let finished = false;
      for (let killAt = 1; killAt <= 6 && !finished; killAt += 1) {
        const dir = join(root, `n${killAt}`);
        await mkdir(dir, { recursive: true });
        const outcome = await runChild(replaceOperations, killAt, join(dir, "mem.db"));
        if (outcome.signal === null) {
          expect(outcome.code, outcome.stderr).toBe(0);
          finished = true;
        } else expect(outcome.signal).toBe("SIGKILL");
        expect([killAt, await filesContaining(dir, CANARY)]).toEqual([killAt, []]);
        const reopened = await SqliteMemoryStore.open(join(dir, "mem.db"));
        expect([
          killAt,
          JSON.stringify([
            await reopened.listOperations({ limit: 1000 }),
            await reopened.exportSnapshot(),
          ]).includes(CANARY),
        ]).toEqual([killAt, false]);
        reopened.close();
      }
      expect(finished, "the restore completed within 6 commits").toBe(true);
    });
  }
});
