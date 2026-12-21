import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryConnector,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// P1-1: an administrator's erase (with the link cascade) must not write another tenant's or another scope's own `record.*` entry
// that names the erased id (by `sourceId`, `targetId`, or `memoryId` with a field). Such an id-only reference is that record's data, so it
// is not counted against the erased record either (fi-security rule (a)). The erased record's own entries, its links and a record of its
// own tenant and scope are scrubbed in the same way as a plain erase.

const CONTENT = "Ana ERASURE_CANARY_1 private note";
const TAG = "ERASURE_CANARY_2";
const LABEL = "ERASURE_CANARY_LINK";
const tenants = {
  a: { orgId: "org-a", ownerId: "owner-a" },
  b: { orgId: "org-b", ownerId: "owner-b" },
};
const agentA = { ...tenants.a, agentId: "agent-a" };

/** Same tenant (org-a), another scope: the erased record and a record of another owner, workspace, agent, session or scope kind. */
const otherScopes = {
  owner: {
    erased: { scope: "user", identity: tenants.a },
    other: { scope: "user", identity: { orgId: "org-a", ownerId: "owner-c" } },
  },
  workspace: {
    erased: { scope: "workspace", identity: { ...tenants.a, workspaceId: "ws-a" } },
    other: { scope: "workspace", identity: { ...tenants.a, workspaceId: "ws-b" } },
  },
  agent: {
    erased: { scope: "agent", identity: agentA },
    other: { scope: "agent", identity: { ...tenants.a, agentId: "agent-b" } },
  },
  session: {
    erased: { scope: "session", identity: { ...tenants.a, sessionId: "session-a" } },
    other: { scope: "session", identity: { ...tenants.a, sessionId: "session-b" } },
  },
  "scope kind (user to agent)": {
    erased: { scope: "user", identity: agentA },
    other: { scope: "agent", identity: agentA },
  },
} as const;

/** The id-only reference shapes another record can hold in its metadata. */
const shapes = {
  sourceId: (id: string) => ({ edge: { sourceId: id, kind: "supports" } }),
  targetId: (id: string) => ({ edge: { targetId: id, kind: "supports" } }),
  memoryIdField: (id: string) => ({ cite: { memoryId: id, field: "summary" } }),
} as const;
type Shape = keyof typeof shapes;

type Kind = "memory" | "file-keyed" | "file-plain";
type Entry = "verifiablyDeleteMemory" | "delete+redactMemoryOperations";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(kind: Kind) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69hf-p1-1-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const options = { tenancy: "multi-tenant" as const };
  const fileOptions = kind === "file-plain" ? { ...options, encryption: false as const } : options;
  const store =
    kind === "memory" ? new InMemoryMemoryStore(options) : new FileMemoryStore(file, fileOptions);
  /** The operation log as stored: for a file store, read back through a fresh handle on the same file. */
  const storedLog = async (): Promise<MemoryOperation[]> =>
    kind === "memory"
      ? store.listOperations()
      : new FileMemoryStore(file, fileOptions).listOperations();
  return { store, options, storedLog };
}

/** A raw store used by an administrator: it lists and deletes across tenants. */
function administrator(store: MemoryConnector): MemoryStore {
  return new Proxy(store as MemoryStore, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true });
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, {
            ...opts,
            allTenants: true,
            actor: { userId: "fixture-administrator" },
          });
      const value = Reflect.get(inner, key),
        own = Reflect.getOwnPropertyDescriptor(inner, key);
      return typeof value === "function" && own?.configurable !== false ? value.bind(inner) : value; // a frozen own property is returned as it is (the proxy invariant)
    },
  });
}

async function erase(entry: Entry, store: MemoryConnector, id: string) {
  if (entry === "verifiablyDeleteMemory")
    return verifiablyDeleteMemory(administrator(store), id, { verifyAttempts: 1 });
  expect(
    await store.delete(id, {
      redactContent: true,
      allTenants: true,
      actor: { userId: "fixture-administrator" },
    }),
  ).toBe(true);
  await store.redactMemoryOperations(id, { includeLinks: true });
  return undefined;
}

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));

for (const kind of ["memory", "file-keyed", "file-plain"] as const) {
  describe(`${kind} store: an administrator's erase leaves another tenant's and another scope's op entries as they were (P1-1)`, () => {
    for (const entry of ["verifiablyDeleteMemory", "delete+redactMemoryOperations"] as const) {
      for (const shape of Object.keys(shapes) as Shape[]) {
        it(`${entry}: another tenant's record.put that names the erased id by ${shape}`, async () => {
          const { store, options, storedLog } = await open(kind);
          const viewA = createTenantScopedMemoryStore(store, tenants.a, options),
            viewB = createTenantScopedMemoryStore(store, tenants.b, options);
          const ana = await viewA.put({
            ...tenants.a,
            scope: "user",
            content: CONTENT,
            tags: [TAG],
            importance: 0.5,
          });
          const bo = await viewB.put({
            ...tenants.b,
            scope: "user",
            content: "Bo keeps a plain note",
            tags: [],
            importance: 0.5,
            metadata: shapes[shape](ana.id),
          });
          const boBefore = entriesOf(await storedLog(), bo.id);
          expect(boBefore, "fixture: Bo's entry names Ana's id").toContain(ana.id);

          const receipt = await erase(entry, store, ana.id);
          const log = await storedLog();
          expect
            .soft(entriesOf(log, bo.id), "an erase of Ana's record wrote Bo's (org-b) op entry")
            .toBe(boBefore);
          if (receipt !== undefined)
            expect
              .soft(receipt, "Bo's (org-b) id-only reference kept Ana's erase unverified")
              .toMatchObject({ verified: true, auditContentResidual: false });
          for (const text of [CONTENT, TAG])
            expect(JSON.stringify(log), "Ana's own entries still hold her text").not.toContain(
              text,
            );
        });

        for (const [where, placed] of Object.entries(otherScopes)) {
          it(`${entry}: a record of the same tenant in another ${where} that names the erased id by ${shape}`, async () => {
            const { store, options, storedLog } = await open(kind);
            const viewA = createTenantScopedMemoryStore(store, placed.erased.identity, options),
              viewOther = createTenantScopedMemoryStore(store, placed.other.identity, options);
            const ana = await viewA.put({
              ...placed.erased.identity,
              scope: placed.erased.scope,
              content: CONTENT,
              tags: [TAG],
              importance: 0.5,
            });
            const note = await viewOther.put({
              ...placed.other.identity,
              scope: placed.other.scope,
              content: "A note of another scope",
              tags: [],
              importance: 0.5,
              metadata: shapes[shape](ana.id),
            });
            const noteBefore = entriesOf(await storedLog(), note.id);
            expect(noteBefore, "fixture: the other-scope entry names Ana's id").toContain(ana.id);

            const receipt = await erase(entry, store, ana.id);
            const log = await storedLog();
            expect
              .soft(
                entriesOf(log, note.id),
                `an erase of Ana's record wrote the op entry of a record in another ${where}`,
              )
              .toBe(noteBefore);
            if (receipt !== undefined)
              expect
                .soft(
                  receipt,
                  `an id-only reference in another ${where} kept Ana's erase unverified`,
                )
                .toMatchObject({ verified: true, auditContentResidual: false });
            for (const text of [CONTENT, TAG])
              expect(JSON.stringify(log), "Ana's own entries still hold her text").not.toContain(
                text,
              );
          });
        }
      }
    }

    it("positive control: the erased record's own entries and its link entries are still scrubbed", async () => {
      const { store, options, storedLog } = await open(kind);
      const viewA = createTenantScopedMemoryStore(store, tenants.a, options);
      const ana = await viewA.put({
        ...tenants.a,
        scope: "user",
        content: CONTENT,
        tags: [TAG],
        importance: 0.5,
      });
      const peer = await viewA.put({
        ...tenants.a,
        scope: "user",
        content: "A peer note",
        tags: [],
        importance: 0.5,
      });
      await store.createLink({
        sourceId: ana.id,
        targetId: peer.id,
        kind: "supports",
        label: LABEL,
      });

      const receipt = await verifiablyDeleteMemory(administrator(store), ana.id, {
        verifyAttempts: 1,
      });
      expect(receipt).toMatchObject({ verified: true, auditContentResidual: false });
      expect(receipt.auditEntriesRedacted).toBeGreaterThan(0);
      const log = JSON.stringify(await storedLog());
      for (const text of [CONTENT, TAG, LABEL])
        expect(
          log,
          "the erase left the erased record's or its link's text in the log",
        ).not.toContain(text);
    });

    it("positive control: a record of the erased record's own tenant and scope that names it by sourceId is still scrubbed", async () => {
      const { store, options, storedLog } = await open(kind);
      const viewA = createTenantScopedMemoryStore(store, tenants.a, options);
      const ana = await viewA.put({
        ...tenants.a,
        scope: "user",
        content: CONTENT,
        tags: [TAG],
        importance: 0.5,
      });
      const own = await viewA.put({
        ...tenants.a,
        scope: "user",
        content: "Ana's other note",
        tags: [],
        importance: 0.5,
        metadata: shapes.sourceId(ana.id),
      });
      expect(entriesOf(await storedLog(), own.id)).toContain(ana.id);

      await verifiablyDeleteMemory(administrator(store), ana.id, { verifyAttempts: 1 });
      expect(
        entriesOf(await storedLog(), own.id),
        "the erase left Ana's id in her own tenant's entry",
      ).not.toContain(ana.id);
    });

    it("control: a tenant view's erase leaves another tenant's op entry as it was", async () => {
      const { store, options, storedLog } = await open(kind);
      const viewA = createTenantScopedMemoryStore(store, tenants.a, options),
        viewB = createTenantScopedMemoryStore(store, tenants.b, options);
      const ana = await viewA.put({
        ...tenants.a,
        scope: "user",
        content: CONTENT,
        tags: [TAG],
        importance: 0.5,
      });
      const bo = await viewB.put({
        ...tenants.b,
        scope: "user",
        content: "Bo keeps a plain note",
        tags: [],
        importance: 0.5,
        metadata: shapes.sourceId(ana.id),
      });
      const boBefore = entriesOf(await storedLog(), bo.id);

      await verifiablyDeleteMemory(viewA, ana.id, { verifyAttempts: 1 });
      const log = await storedLog();
      expect(entriesOf(log, bo.id), "a tenant view's erase wrote Bo's (org-b) op entry").toBe(
        boBefore,
      );
      for (const text of [CONTENT, TAG])
        expect(JSON.stringify(log), "Ana's own entries still hold her text").not.toContain(text);
    });

    for (const shape of Object.keys(shapes) as Shape[]) {
      it(`a tenant view's erase is not held unverified by another tenant's id-only reference (${shape})`, async () => {
        const { store, options } = await open(kind);
        const viewA = createTenantScopedMemoryStore(store, tenants.a, options),
          viewB = createTenantScopedMemoryStore(store, tenants.b, options);
        const ana = await viewA.put({
          ...tenants.a,
          scope: "user",
          content: CONTENT,
          tags: [TAG],
          importance: 0.5,
        });
        await viewB.put({
          ...tenants.b,
          scope: "user",
          content: "Bo keeps a plain note",
          tags: [],
          importance: 0.5,
          metadata: shapes[shape](ana.id),
        });

        const receipt = await verifiablyDeleteMemory(viewA, ana.id, { verifyAttempts: 1 });
        expect(
          receipt,
          "Bo's (org-b) id-only reference kept Ana's tenant-view erase unverified",
        ).toMatchObject({ verified: true, auditContentResidual: false });
      });
    }
  });
}
