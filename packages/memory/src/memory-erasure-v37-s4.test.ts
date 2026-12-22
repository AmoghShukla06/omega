import { describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { erasureEntryWriteGuard, InMemoryMemoryStore, type MemoryRecord } from "./stores/memory.js";

// v3.7 lead steer 4 (fi-security 7d30adbf + correction 2db07e34): an empty or missing orgId is handled by the ONE shared single-organization
// predicate. Evidence class: deterministic fixtures (the exported write guard over live records and a log in the core shape; one store cell through
// verifiablyDeleteMemory). No model, no network. Synthetic canary only.

const at = "2026-11-27T00:00:00.000Z";
const TEXT = "ZZV37_S4_SYNTH_CANARY private note";
const PLACE = {
  scope: "session" as const,
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const rec = (id: string, extra: Record<string, unknown> = {}): MemoryRecord =>
  ({
    id,
    ...PLACE,
    content: TEXT,
    tags: [],
    importance: 0.5,
    createdAt: at,
    updatedAt: at,
    ...extra,
  }) as MemoryRecord;
const entryOf = (id: string, names: string) => ({
  id: `op-${id}`,
  kind: "record.put",
  createdAt: at,
  memoryId: id,
  after: { ...rec(id), metadata: { cites: names } },
});
const guardOf = (store: object, held: readonly MemoryRecord[], log: readonly object[]) => {
  const byId = new Map(held.map((record) => [record.id, record]));
  return erasureEntryWriteGuard(
    store,
    "mem_e",
    log,
    (key) => byId.get(key),
    () => held,
  );
};

describe("steer 4: the empty organization through the shared single-organization predicate", () => {
  it('s4 RED (a) multi-tenant store, two records with orgId "": not equal, the other record\'s entry is not written', () => {
    const held = [rec("mem_e", { orgId: "" }), rec("mem_x", { orgId: "" })],
      log = [entryOf("mem_x", "mem_e")];
    expect(guardOf({ tenancy: "multi-tenant" }, held, log)(log[0]!)).toBe(false);
  });
  it("s4 RED (b) single-org configured store, org-less records only: the other live record's entry is written (live-to-live)", () => {
    const held = [rec("mem_e"), rec("mem_x")],
      log = [entryOf("mem_x", "mem_e")];
    expect(guardOf({ tenancy: "single-org" }, held, log)(log[0]!)).toBe(true);
  });
  it("s4 RED (b) single-org store (default), an ordinary erase of an org-less record scrubs its own entries and verifies true", async () => {
    const store = new InMemoryMemoryStore();
    const record = await store.put({ ...PLACE, content: TEXT, tags: [], importance: 0.5 });
    await store.update(record.id, { tags: ["x"] });
    const receipt = await verifiablyDeleteMemory(store, record.id, {
      verifyAttempts: 1,
      verifyRetryDelayMs: 0,
    });
    expect(JSON.stringify(await store.listOperations())).not.toContain(TEXT);
    expect(receipt.verified).toBe(true);
  });
  it("s4 RED (c) single-org configured store where one record carries an orgId: fail closed, the org-less entry is not written", () => {
    const held = [rec("mem_e"), rec("mem_x"), rec("mem_y", { orgId: "org-a" })],
      log = [entryOf("mem_x", "mem_e")];
    expect(guardOf({ tenancy: "single-org" }, held, log)(log[0]!)).toBe(false);
  });
});
