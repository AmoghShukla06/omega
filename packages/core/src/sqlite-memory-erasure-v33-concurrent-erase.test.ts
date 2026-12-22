import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.3 (RED agent) on SqliteMemoryStore: two CONCURRENT verifiablyDeleteMemory calls for the same id on one store object both return
// verified:true, 50 pairs on one store; afterwards the record is not listed, no tombstone for it is left, and its canary is absent from the op log
// and from the database files. The fail-closed verify stays as it is. The memory-package cases (file and in-memory stores, different ids,
// a thrown erase) are in packages/memory/src/memory-erasure-v33-concurrent-erase.test.ts.
// Evidence class: deterministic fixtures through the public entry point verifiablyDeleteMemory (no model, no network).
// Synthetic fixtures; canaries ERASURE_CANARY_V33_<n>.

const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const T = { timeout: 120_000 };
const PAIRS = 50;
const dirs: string[] = [];
const stores: SqliteMemoryStore[] = [];
afterAll(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      /* closed */
    }
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function dirBytes(dir: string): Promise<string> {
  let text = "";
  for (const name of await readdir(dir)) {
    try {
      text += await readFile(join(dir, name), "latin1");
    } catch {
      /* a directory or a file gone mid-read */
    }
  }
  return text;
}

describe("v3.3 concurrent erases of one id on one SqliteMemoryStore", () => {
  it(
    `SqliteMemoryStore: ${PAIRS} concurrent erase pairs of one id each verify, and leave no record, tombstone or canary`,
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "omega-ome69v33-concurrent-sqlite-"));
      dirs.push(dir);
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      stores.push(store);
      const failures: string[] = [];
      for (let i = 0; i < PAIRS; i += 1) {
        const canary = `ERASURE_CANARY_V33_${301 + i}`;
        const record = await store.put({
          scope: "workspace",
          workspaceId: "ws-v33",
          content: `Ana waters the ferns ${canary}`,
          importance: 0.5,
          tags: [],
          metadata: { omegaRetentionClass: "operational" },
        } as Parameters<MemoryStore["put"]>[0]);
        const [first, second] = await Promise.all([
          verifiablyDeleteMemory(store, record.id, FAST),
          verifiablyDeleteMemory(store, record.id, FAST),
        ]);
        const why: string[] = [];
        if (first.verified !== true)
          why.push(
            `first verified=${String(first.verified)} reasons=${JSON.stringify(first.physicalResidualReasons ?? [])} audit=${String(first.auditContentResidual)}`,
          );
        if (second.verified !== true)
          why.push(
            `second verified=${String(second.verified)} reasons=${JSON.stringify(second.physicalResidualReasons ?? [])} audit=${String(second.auditContentResidual)}`,
          );
        if ((await store.list()).some((r) => r.id === record.id)) why.push("record still listed");
        const withTombstones = store as unknown as {
          listTombstones?: (options: { allTenants: boolean }) => Promise<Array<{ id: string }>>;
        };
        if (
          typeof withTombstones.listTombstones === "function" &&
          (await withTombstones.listTombstones({ allTenants: true })).some(
            (t) => t.id === record.id,
          )
        )
          why.push("tombstone left");
        if (JSON.stringify(await store.listOperations()).includes(canary))
          why.push("canary in op log");
        if ((await dirBytes(dir)).includes(canary)) why.push("canary in database file bytes");
        if (why.length > 0) failures.push(`sqlite pair ${i} (${canary}): ${why.join("; ")}`);
      }
      expect(
        failures.length,
        `failed pairs ${failures.length}/${PAIRS}:\n${failures.join("\n")}`,
      ).toBe(0);
    },
    T,
  );
});
