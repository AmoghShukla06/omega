import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { MemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.8f (lead steer on writer E's finding t51231) on core SQLite. Evidence class: deterministic fixtures through public entry points
// (SqliteMemoryStore put, delete, exportSnapshot, restoreSnapshot). No model, no network. Synthetic canaries.
// RED: Bo (org-b, or no organization through a single-org handle: unproven) is put under X and plainly deleted; an administrator's restore of a
// bundle that names X and carries it in `erasedIds` lists X and scrubs X's log rows inside the restore. Bo's rows the store kept (the restore does not
// replace the log) are another organization's, or an unproven one's: they stay BYTE-IDENTICAL.

const BTEXT = "Bo ZZV38F_SQLITE_SCRUB_CANARY note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const PLACE = {
  scope: "session" as const,
  ownerId: "owner-b",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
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
const rows = async (store: SqliteMemoryStore) =>
  (await store.listOperations({ allTenants: true } as never))
    .map((op) => JSON.stringify(op))
    .filter((entry) => entry.includes(BTEXT) && !entry.includes('"kind":"snapshot.'));

describe("SQLite restore scrub of a carried erased id (v3.8f, writer E finding t51231)", () => {
  for (const holder of ["org-b", "no organization (single-org handle, unproven)"] as const) {
    // Was OPEN on writer F's branch (fails at REL, 593dc84c and F's head; skipped, not flipped). The v3.8 fold leaves the rows a restore's scrub finds
    // already held for an id the store holds no place for, so it runs here, with sqlite-memory-restore-cross-org-t1-r5 unedited.
    it(`v38f-sqlite-restore-scrub RED [Bo ${holder}]: a restore carrying X in erasedIds leaves Bo's kept rows byte-identical`, {
      timeout: 60_000,
    }, async () => {
      const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38f-scrub-"));
      dirs.push(dir);
      const file = join(dir, "mem.db");
      let store: SqliteMemoryStore;
      if (holder === "org-b") {
        store = await SqliteMemoryStore.open(file, { tenancy: "multi-tenant" });
        stores.push(store);
      } else {
        const single = await SqliteMemoryStore.open(file, { tenancy: "single-org" });
        stores.push(single);
        const bo = await single.put({
          ...PLACE,
          content: BTEXT,
          tags: [],
          importance: 0.5,
        } as never);
        expect(await single.delete(bo.id, { ...admin } as never)).toBe(true);
        single.close();
        store = await SqliteMemoryStore.open(file, { tenancy: "multi-tenant" });
        stores.push(store);
      }
      if (holder === "org-b") {
        const bo = await store.put({
          orgId: "org-b",
          ...PLACE,
          content: BTEXT,
          tags: [],
          importance: 0.5,
        } as never);
        expect(await store.delete(bo.id, { ...admin } as never)).toBe(true);
      }
      const pre = await rows(store);
      expect(pre.length, "fixture: Bo's rows hold Bo's text").toBeGreaterThan(0);
      const id = (JSON.parse(pre[0]!) as { memoryId: string }).memoryId;
      const bundle = (await store.exportSnapshot({ ...admin } as never)) as unknown as Record<
        string,
        unknown
      >;
      await store
        .restoreSnapshot(
          { ...bundle, erasedIds: [id] } as never,
          { ...admin, allowFingerprintMismatch: true } as never,
        )
        .catch((error: unknown) => {
          throw error;
        });
      const post = await rows(store);
      expect
        .soft(
          pre.filter((entry) => !post.includes(entry)).length,
          "the restore wrote Bo's rows of a carried erased id",
        )
        .toBe(0);
    });
  }
});
void (undefined as unknown as MemoryStore);
