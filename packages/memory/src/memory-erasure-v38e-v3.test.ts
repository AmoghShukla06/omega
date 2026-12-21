import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import {
  erasureEntryWriteGuard,
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryStore,
} from "./stores/memory.js";

// v3.8e (writer E; fi-security 0537f419 V3 and the lead steer on f3235d83 ruling 1): an erased id with NO PLACE (no live record and no place
// the store holds for it) is unattributable: the erase guard counts its own entries and writes none of them, and the receipt reads verified:false.
// Evidence class: deterministic fixtures through public entry points (put, update, delete, redactMemoryOperations, importPortableState, exportSnapshot,
// restoreSnapshot, verifiablyDeleteMemory) plus the exported write guard. No model, no network. Synthetic canaries only.
//
// Routes to an unplaced id: (1) a plain delete, then the caller's redactMemoryOperations; (2) a plain delete, then an import carries the id onto the erased
// list; (3) a plain delete, then a restore carries the id onto the erased list. Each with Bo's own entries in org-b, and with no organization (unproven:
// written through a single-org handle, or held by a single-org-configured in-memory store; an unplaced id never uses the single-org exception, 7d30adbf).
// Controls: a PLACED id (a live record, org/owner/scope/bound id proven) is still scrubbed and verifies true, as at REL.

const ATEXT = "Ana ZZV38E_V3_SYNTH_ORGA note";
const BTEXT = "Bo ZZV38E_V3_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const PLACE = {
  scope: "session" as const,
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
type Holder = "org-b" | "unproven (no organization)";
type Route =
  | "plain delete + redactMemoryOperations"
  | "plain delete + import carries the id"
  | "plain delete + restore carries the id";
type Store = InMemoryMemoryStore | FileMemoryStore;
async function open(
  kind: Kind,
  holder: Holder,
): Promise<{ handle: () => Store; writer: () => Store }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38e-v3-"));
  dirs.push(dir);
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore({
      tenancy: holder === "org-b" ? "multi-tenant" : "single-org",
    });
    return { handle: () => store, writer: () => store };
  }
  const file = path.join(dir, "memory.json"),
    plain = kind === "file-plain" ? { encryption: false as const } : {};
  const make = () => new FileMemoryStore(file, { tenancy: "multi-tenant", ...plain } as never);
  return {
    handle: make,
    writer:
      holder === "org-b"
        ? make
        : () => new FileMemoryStore(file, { tenancy: "single-org", ...plain } as never),
  };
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
const ops = async (store: Store) =>
  (await store.listOperations({ allTenants: true } as never)).map((op) => JSON.stringify(op));

/** Bo put and updated under X, then plain-deleted (no erase: no place is noted), then the route's step that leaves X unplaced. */
async function unplaced(
  kind: Kind,
  holder: Holder,
  route: Route,
): Promise<{ handle: () => Store; id: string; pre: string[] }> {
  const opened = await open(kind, holder),
    writer = opened.writer();
  const bo = await writer.put({
    ...(holder === "org-b" ? { orgId: "org-b" } : {}),
    ...PLACE,
    content: BTEXT,
    tags: [],
    importance: 0.5,
  } as never);
  await writer.update(bo.id, { tags: ["bo-updated"] }, { ...admin } as never);
  expect(await writer.delete(bo.id, { ...admin } as never)).toBe(true);
  const deleted = (await opened.handle().listOperations({ allTenants: true } as never)).filter(
    (op) => op.memoryId === bo.id && op.kind === "record.delete",
  );
  expect(deleted.length, "fixture: one plain record.delete").toBe(1);
  expect(
    Object.hasOwn(deleted[0]!.before ?? {}, "orgId"),
    "fixture fact: a store-written delete's `before` carries no orgId, so it cannot place the id",
  ).toBe(false);
  if (route === "plain delete + import carries the id")
    await opened.handle().importPortableState({
      records: [],
      blocks: [],
      links: [],
      operations: [],
      erasedIds: [bo.id],
    } as never);
  if (route === "plain delete + restore carries the id") {
    const bundle = (await opened.handle().exportSnapshot({ ...admin } as never)) as Record<
      string,
      unknown
    >;
    await opened
      .handle()
      .restoreSnapshot(
        { ...bundle, erasedIds: [bo.id] } as never,
        { ...admin, allowFingerprintMismatch: true } as never,
      );
  } // an administrator restores a bundle whose erased list names the id
  const pre = (await ops(opened.handle())).filter((entry) => entry.includes(BTEXT));
  expect(pre.length, "fixture: Bo's own entries hold Bo's text").toBeGreaterThanOrEqual(2);
  return { handle: opened.handle, id: bo.id, pre };
}

describe("V3 in the erase guard (v3.8e, 0537f419 V3): an unplaced id's own entries are counted and never written", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const)
    for (const holder of ["org-b", "unproven (no organization)"] as const)
      for (const route of [
        "plain delete + redactMemoryOperations",
        "plain delete + import carries the id",
        "plain delete + restore carries the id",
      ] as const) {
        it(`v3e RED [${kind}] [Bo ${holder}] [${route}]: redactMemoryOperations writes none of Bo's entries`, async () => {
          const { handle, id, pre } = await unplaced(kind, holder, route);
          const store = handle();
          const written = await store.redactMemoryOperations(id, { ...admin } as never);
          await handle()
            .put({
              orgId: "org-a",
              ...PLACE,
              sessionId: "session-z",
              content: "unrelated",
              tags: [],
              importance: 0.5,
            } as never)
            .catch(() => undefined); // a later publish (the File scrub)
          const post = await ops(handle());
          if (kind === "inmemory" && holder === "unproven (no organization)") {
            // v3.8 H3: fi-security f3235d83 #1 (allowed refinement) + 28d5a8be + 3a107e45 Q2: a single-org-configured in-memory store with no organization anywhere (the gate passes) places Bo's id from his OWN newest store-written record.delete (before: owner, scope, bound id; not import-marked; no newer delete): written, verified:true. Paired negatives (before absent, import-marked, foreign newer): memory-erasure-v38h3-pairs.test.ts
            expect
              .soft(
                pre.filter((entry) => post.includes(entry)).length,
                "an own-delete-placed id's entry was left",
              )
              .toBe(0);
            expect.soft(written, "entries written for an own-delete-placed id").toBeGreaterThan(0);
            return;
          }
          expect
            .soft(
              pre.filter((entry) => !post.includes(entry)).length,
              "the guard wrote an unplaced id's own entries",
            )
            .toBe(0);
          expect.soft(written, "entries counted as written for an unplaced id").toBe(0);
        });
        it(`v3e RED [${kind}] [Bo ${holder}] [${route}]: verifiablyDeleteMemory leaves Bo's entries byte-identical and reads verified:false`, async () => {
          const { handle, id, pre } = await unplaced(kind, holder, route);
          const receipt = await verifiablyDeleteMemory(
            administrator(handle() as MemoryStore),
            id,
            FAST,
          );
          await handle()
            .put({
              orgId: "org-a",
              ...PLACE,
              sessionId: "session-z",
              content: "unrelated",
              tags: [],
              importance: 0.5,
            } as never)
            .catch(() => undefined);
          const post = await ops(handle());
          if (kind === "inmemory" && holder === "unproven (no organization)") {
            // v3.8 H3: fi-security f3235d83 #1 (allowed refinement) + 28d5a8be + 3a107e45 Q2: a single-org-configured in-memory store with no organization anywhere (the gate passes) places Bo's id from his OWN newest store-written record.delete (before: owner, scope, bound id; not import-marked; no newer delete): written, verified:true. Paired negatives (before absent, import-marked, foreign newer): memory-erasure-v38h3-pairs.test.ts
            const left = post.filter((entry) => entry.includes(BTEXT));
            if (route === "plain delete + restore carries the id") {
              // the restore's own snapshot.restore entry embeds copies of Bo's entries the erase cannot prove (R-1, c88774ea): left byte-identical and counted, so the receipt fails closed
              expect
                .soft(
                  left.every(
                    (entry) => JSON.parse(entry).kind === "snapshot.restore" || pre.includes(entry),
                  ),
                  "an entry other than the restore's own was left holding Bo's text",
                )
                .toBe(true);
              expect
                .soft(receipt.verified, "verified:true while the restore entry holds Bo's text")
                .toBe(false);
              return;
            }
            expect.soft(left.length, "Bo's text left after an own-delete-placed erase").toBe(0);
            expect.soft(receipt.verified, "an own-delete-placed erase").toBe(true);
            return;
          }
          expect
            .soft(
              pre.filter((entry) => !post.includes(entry)).length,
              "the erase wrote an unplaced id's own entries",
            )
            .toBe(0);
          expect
            .soft(receipt.verified, "verified:true while Bo's entries hold Bo's text")
            .toBe(false);
        });
      }
});

describe("V3 guard unit (v3.8e): an id with no live record and no held place", () => {
  const at = "2026-11-27T00:00:00.000Z",
    snap = {
      id: "mem_v3e",
      ...PLACE,
      content: BTEXT,
      tags: [],
      importance: 0.5,
      createdAt: at,
      updatedAt: at,
    };
  const cases: Array<[string, Record<string, unknown>]> = [
    ["no organization in the snapshots", snap],
    ["org-b in the snapshots", { ...snap, orgId: "org-b" }],
    [
      "org-a with owner, scope and bound id in the delete's before (a full place in log content)",
      { ...snap, orgId: "org-a" },
    ],
  ];
  for (const [label, held] of cases)
    for (const tenancy of [undefined, "single-org"] as const) {
      it(`v3e guard RED [${label}] [store ${tenancy ?? "unconfigured"}]: the put, the update and the delete are all refused`, () => {
        const log = [
          { id: "op1", kind: "record.put", createdAt: at, memoryId: "mem_v3e", after: held },
          {
            id: "op2",
            kind: "record.update",
            createdAt: at,
            memoryId: "mem_v3e",
            before: held,
            after: { ...held, tags: ["x"] },
          },
          { id: "op3", kind: "record.delete", createdAt: at, memoryId: "mem_v3e", before: held },
        ];
        const guard = erasureEntryWriteGuard(
          tenancy === undefined ? {} : { tenancy },
          "mem_v3e",
          log,
          () => undefined,
          () => [],
        );
        expect(log.map((entry) => guard(entry))).toEqual(
          label === "no organization in the snapshots" && tenancy === "single-org"
            ? [true, true, true]
            : [false, false, false],
        ); // v3.8 H3: [no organization][single-org] was all-refused: fi-security f3235d83 #1 (allowed refinement) + 28d5a8be + 3a107e45 Q2: the gate passes and op3 is the id's own newest delete whose before holds owner, scope and bound id: placed. Paired negatives (op3 before absent, import-marked, a newer delete of another place): memory-erasure-v38h3-pairs.test.ts
      });
    }
});

describe("V3 controls (v3.8e): a placed id's own entries are scrubbed and verify true (REL parity)", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const)
    for (const tenancy of ["multi-tenant (org-a)", "single-org (no organization)"] as const) {
      it(`v3e control [${kind}] [${tenancy}]: Ana live, put and updated; erase Ana: her own entries scrubbed, verified:true`, async () => {
        const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38e-v3c-"));
        dirs.push(dir);
        const single = tenancy.startsWith("single"),
          config = {
            tenancy: single ? "single-org" : "multi-tenant",
            ...(kind === "file-plain" ? { encryption: false } : {}),
          };
        const store: Store =
          kind === "inmemory"
            ? new InMemoryMemoryStore(config as never)
            : new FileMemoryStore(path.join(dir, "memory.json"), config as never);
        const ana = await store.put({
          ...(single ? {} : { orgId: "org-a" }),
          ...PLACE,
          content: ATEXT,
          tags: [],
          importance: 0.5,
        } as never);
        await store.update(ana.id, { tags: ["ana-updated"] }, { ...admin } as never);
        expect(
          (await ops(store)).filter((entry) => entry.includes(ATEXT)).length,
          "fixture: Ana's entries hold her text",
        ).toBeGreaterThanOrEqual(2);
        const receipt = await verifiablyDeleteMemory(
          administrator(store as MemoryStore),
          ana.id,
          FAST,
        );
        expect
          .soft(
            (await ops(store)).filter((entry) => entry.includes(ATEXT)).length,
            "a placed id's own entries were left",
          )
          .toBe(0);
        expect.soft(receipt.verified, "a placed id's erase does not verify").toBe(true);
      });
    }
});
