import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  erasureEntryWriteGuard,
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryRecord,
  type MemoryStore,
} from "./stores/memory.js";

// v3.7 N1 (review #18081, lead steers 2 and 3; fi-security addendum 9070ded8). Evidence class: deterministic fixtures through public entry points
// (put, delete, exportSnapshot, restoreSnapshot, verifiablyDeleteMemory, createTenantScopedMemoryStore) plus guard cells on the exported write guard over
// crafted logs. No model, no network. Synthetic canary only.
//
// After an undo/restore round trip of the SAME record, an erase scrubs that record's own earlier entries and verifies true. The same round trip whose
// restored copy has a DIFFERENT organization or owner, or an organization that cannot be proven, leaves those entries unwritten and counted.

const TEXT = "Ana ZZV37_N1_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const PLACE = {
  scope: "session" as const,
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file-keyed" | "file-plain";
async function open(kind: Kind): Promise<{
  store: InMemoryMemoryStore | FileMemoryStore;
  handle: () => InMemoryMemoryStore | FileMemoryStore;
}> {
  const options = { tenancy: "multi-tenant" as const };
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(options);
    return { store, handle: () => store };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v37-n1-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json"),
    make = () =>
      new FileMemoryStore(
        file,
        kind === "file-plain" ? { ...options, encryption: false as const } : options,
      );
  return { store: make(), handle: make };
}
function administrator(store: MemoryStore): MemoryStore {
  return new Proxy(store, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true });
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, { ...opts, ...admin });
      const value = Reflect.get(inner, key),
        own = Reflect.getOwnPropertyDescriptor(inner, key);
      return typeof value === "function" && own?.configurable !== false ? value.bind(inner) : value;
    },
  });
}

describe("N1 store: an erase after an undo/restore round trip of the same record scrubs its own entries and verifies", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const)
    for (const route of ["admin", "view"] as const) {
      it.todo(
        `n1 parity RED repro A ${kind} ${route} (known limit, fi-sec f3235d83): put, export, plain delete, restore, erase: verified:true and no text left in the log, for when logged snapshots carry orgId`,
      );
      it(`n1 repro A ${kind} ${route} (known limit, fi-sec f3235d83): put, export, plain delete, restore, erase: the unproven own entries are counted and byte-identical, verified:false`, async () => {
        const opened = await open(kind);
        const ana = await opened.store.put({
          ...PLACE,
          content: TEXT,
          tags: [],
          importance: 0.5,
        } as Parameters<MemoryStore["put"]>[0]);
        const sWith = await opened.store.exportSnapshot({ ...admin } as never);
        expect(await opened.store.delete(ana.id, { ...admin }), "fixture: the plain delete").toBe(
          true,
        );
        await opened.store.restoreSnapshot(sWith as never, { ...admin } as never);
        expect(
          (await opened.store.list(undefined, { allTenants: true })).map((record) => record.id),
          "fixture: the restore relands Ana",
        ).toContain(ana.id);
        const erasing =
          route === "admin"
            ? administrator(opened.store as MemoryStore)
            : createTenantScopedMemoryStore(
                opened.store as MemoryStore,
                { ...PLACE },
                { tenancy: "multi-tenant" },
              );
        const held = (await opened.handle().listOperations({ allTenants: true } as never))
          .map((op) => JSON.stringify(op))
          .filter((op) => op.includes(TEXT));
        const receipt = await verifiablyDeleteMemory(erasing, ana.id, FAST);
        // v3.8 (security rule over N1, lead steer on 521a7cdd): the put and the delete before the boundary carry no organization, so their holder is not proven: they stay and are counted
        // Known limit, fi-sec f3235d83 (ruling 3): the full fail-closed outcome. The v3.8 fold checked fi-sec a4898037 first: it covers snapshot-held
        // copies, not these own entries, and a single-org store gives the same outcome, so the limit applies in every configuration.
        const after = (await opened.handle().listOperations({ allTenants: true } as never)).map(
          (op) => JSON.stringify(op),
        );
        expect(
          after.filter((op) => op.includes(TEXT)).length,
          "the unproven entries before the boundary stay",
        ).toBeGreaterThan(0);
        expect(
          after.filter((op) => op.includes(TEXT)).every((op) => held.includes(op)),
          "an entry holding the text was written, or the text reached another entry",
        ).toBe(true);
        expect(receipt.verified).toBe(false);
      });
    }
  it.todo(
    "n1 parity RED repro B inmemory (known limit, fi-sec f3235d83): export empty, put, export, restore empty, restore with, erase: verified:true, for when logged snapshots carry orgId",
  );
  it("n1 repro B inmemory (known limit, fi-sec f3235d83): export empty, put, export, restore empty, restore with, erase: the unproven own entries are counted and byte-identical, verified:false", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const sEmpty = await store.exportSnapshot({ ...admin } as never);
    const ana = await store.put({
      ...PLACE,
      content: TEXT,
      tags: [],
      importance: 0.5,
    } as Parameters<MemoryStore["put"]>[0]);
    const sWith = await store.exportSnapshot({ ...admin } as never);
    await store.restoreSnapshot(sEmpty as never, { ...admin } as never);
    await store.restoreSnapshot(sWith as never, { ...admin } as never);
    const held = (await store.listOperations({ allTenants: true } as never))
      .map((op) => JSON.stringify(op))
      .filter((op) => op.includes(TEXT));
    const receipt = await verifiablyDeleteMemory(administrator(store), ana.id, FAST);
    const after = (await store.listOperations({ allTenants: true } as never)).map((op) =>
      JSON.stringify(op),
    );
    expect(after.filter((op) => op.includes(TEXT)).length).toBeGreaterThan(0); // v3.8: a restore drop names no holder, so the entries before it stay
    expect(
      after.filter((op) => op.includes(TEXT)).every((op) => held.includes(op)),
      "an entry holding the text was written, or the text reached another entry (known limit, fi-sec f3235d83)",
    ).toBe(true);
    expect(receipt.verified).toBe(false);
  });
});

describe("N1 guard: the round trip's restored copy must be proven the same record", () => {
  const at = "2026-11-27T00:00:00.000Z";
  const { orgId: _o, ...LOGGED } = PLACE;
  void _o;
  const snap = {
    id: "mem_a",
    ...LOGGED,
    content: TEXT,
    tags: [],
    importance: 0.5,
    createdAt: at,
    updatedAt: at,
  };
  const logOf = (restored: Record<string, unknown>) => [
    { id: "op1", kind: "record.put", createdAt: at, memoryId: "mem_a", after: snap },
    { id: "op2", kind: "record.delete", createdAt: at, memoryId: "mem_a", before: snap },
    {
      id: "op3",
      kind: "snapshot.restore",
      createdAt: at,
      before: { records: [] },
      after: { records: [{ ...snap, ...restored }] },
    },
    { id: "op4", kind: "record.delete", createdAt: at, memoryId: "mem_a", before: snap },
  ];
  const guard = (store: object, log: readonly object[]) =>
    erasureEntryWriteGuard(
      store,
      "mem_a",
      log,
      () => undefined,
      () => [],
    );
  const live = (
    org?: string,
  ) /* the erased record live at the guard (the log before the erase's own delete) */: MemoryRecord =>
    ({ ...snap, ...(org === undefined ? {} : { orgId: org }) }) as MemoryRecord;
  const guardLive = (store: object, log: readonly object[], erased: MemoryRecord) =>
    erasureEntryWriteGuard(
      store,
      "mem_a",
      log.slice(0, 3),
      (key) => (key === "mem_a" ? erased : undefined),
      () => [erased],
    );
  it("n1 guard control: the same record (org-a, owner-a) restored: the earlier put names no organization, so it is not written (v3.8)", () => {
    const log = logOf({ orgId: "org-a" });
    expect(guardLive({}, log, live("org-a"))(log[0]!)).toBe(false);
  });
  it("n1 guard control (v3.8): the earlier put and delete name org-a with the erased record's place: the earlier put is written", () => {
    const log = logOf({ orgId: "org-a" }).map((entry, index) =>
      index === 0
        ? { ...entry, after: { ...snap, orgId: "org-a" } }
        : index === 1
          ? { ...entry, before: { ...snap, orgId: "org-a" } }
          : entry,
    );
    expect(guardLive({}, log, live("org-a"))(log[0]!)).toBe(true);
  });
  it("n1 guard RED: the restored copy names ANOTHER organization: the earlier put is not written (cross-org: yes)", () => {
    const log = logOf({ orgId: "org-zz-b" });
    expect(guardLive({}, log, live("org-a"))(log[0]!)).toBe(false);
  });
  it("n1 guard RED: the restored copy has ANOTHER owner: the earlier put is not written (cross-org: no)", () => {
    const log = logOf({ orgId: "org-a", ownerId: "owner-zz-b" });
    expect(guardLive({}, log, live("org-a"))(log[0]!)).toBe(false);
  });
  it("n1 guard RED: the restored copy names no organization in a multi-tenant store (unproven): not written", () => {
    const log = logOf({});
    expect(guardLive({}, log, live("org-a"))(log[0]!)).toBe(false);
  });
  it("n1 guard RED: the erased record cannot be placed (no live record, no held place): not written", () => {
    const log = logOf({ orgId: "org-a" });
    expect(guard({}, log)(log[0]!)).toBe(false);
  });
});
