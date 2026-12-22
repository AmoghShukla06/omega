import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ERASURE_BUNDLE_WALK_MAX_DEPTH } from "./internal/erasure-bundle-orgs.js";
import {
  erasureDataCarriesOrg,
  erasureStoreSingleOrg,
} from "./stores/memory-audit-erasure-copy.js";
import {
  erasureEntryWriteGuard,
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryRecord,
} from "./stores/memory.js";

// v3.8 (lead steer 3, review #18164 findings F1 and F5, record d3de0fb4). Evidence class: deterministic fixtures through public entry points
// (put, delete, exportSnapshot, restoreSnapshot, importPortableState, verifiablyDeleteMemory) plus guard cells on the exported write guard over crafted
// logs. No model, no network. Synthetic canaries only.
//
// F1 / V2 (repair boundary): a tenant-id repair boundary of another holder followed by a restore of the erased record's place opens nothing.
// R1 owner: the repair boundary entry is the erased record's only when BOTH its `before` and its `after` name the erased record's owner exactly.
// F5: the single-organization exception is off when an orgId sits only inside a logged snapshot bundle (a restored record since deleted).

const TEXT = "ZZV38_L3_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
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

describe("F1 / V2 guard cells (v3.8): a repair boundary of another holder, then a restore of the erased place", () => {
  const at = "2026-11-27T00:00:00.000Z";
  const snap = {
    id: "mem_l3",
    ...PLACE,
    content: TEXT,
    tags: [],
    importance: 0.5,
    createdAt: at,
    updatedAt: at,
  };
  const erased = { ...snap, orgId: "org-a" } as unknown as MemoryRecord;
  it("v2 repair RED: Bo's put, a tenant-id repair of Bo, a restore holding org-a's record: Bo's put and the repair are not written", () => {
    const log = [
      { id: "op1", kind: "record.put", createdAt: at, memoryId: "mem_l3", after: snap },
      {
        id: "op2",
        kind: "record.put",
        createdAt: at,
        memoryId: "mem_l3",
        before: snap,
        after: snap,
        metadata: { tenantIdRepair: { fields: [{ field: "orgId", from: "", to: "org-b" }] } },
      },
      {
        id: "op3",
        kind: "snapshot.restore",
        createdAt: at,
        before: { records: [] },
        after: { records: [{ ...snap, orgId: "org-a" }] },
      },
    ];
    const guard = erasureEntryWriteGuard(
      {},
      "mem_l3",
      log,
      (id) => (id === "mem_l3" ? erased : undefined),
      () => [erased],
    );
    expect(log.slice(0, 2).map((entry) => guard(entry))).toEqual([false, false]);
  });
  it("R1 owner RED: a repair boundary whose `before` names another owner is not the erased record's (owner-exact on both snapshots)", () => {
    const log = [
      { id: "op1", kind: "record.put", createdAt: at, memoryId: "mem_l3", after: snap },
      {
        id: "op2",
        kind: "record.put",
        createdAt: at,
        memoryId: "mem_l3",
        before: { ...snap, ownerId: "owner-zz-b" },
        after: snap,
        metadata: { tenantIdRepair: { fields: [{ field: "orgId", from: "", to: "org-a" }] } },
      },
    ];
    const guard = erasureEntryWriteGuard(
      {},
      "mem_l3",
      log,
      (id) => (id === "mem_l3" ? erased : undefined),
      () => [erased],
    );
    expect(guard(log[1]!), "the repair entry of another owner's record was admitted").toBe(false);
  });
  it("R1 owner CONTROL: a repair boundary whose `before` and `after` name the erased owner is written", () => {
    const log = [
      { id: "op1", kind: "record.put", createdAt: at, memoryId: "mem_l3", after: snap },
      {
        id: "op2",
        kind: "record.put",
        createdAt: at,
        memoryId: "mem_l3",
        before: snap,
        after: snap,
        metadata: { tenantIdRepair: { fields: [{ field: "orgId", from: "", to: "org-a" }] } },
      },
    ];
    const guard = erasureEntryWriteGuard(
      {},
      "mem_l3",
      log,
      (id) => (id === "mem_l3" ? erased : undefined),
      () => [erased],
    );
    expect(guard(log[1]!)).toBe(true);
  });
});

// F5 is moved to writer C (lead steer 5: run ome69v38c, branch lane/omega-memory/-hotfix-v38c, owns erasureDataCarriesOrg). These cells failed on
// writer A's branch alone (see the v3.8 RESULT) and were skipped there, not flipped; the v3.8 fold carries writer C's helper, so they run here.
describe("F5 (v3.8, P1 per fi-security ca4024d9): an orgId anywhere inside a logged snapshot or bundle entry turns the single-organization exception off", () => {
  const at = "2026-11-27T00:00:00.000Z",
    z = {
      id: "mem_z",
      orgId: "org-z",
      ...PLACE,
      content: "Z",
      tags: [],
      importance: 0.5,
      createdAt: at,
      updatedAt: at,
    };
  const cells: Array<[string, unknown]> = [
    [
      "snapshot.restore after.records",
      { id: "op1", kind: "snapshot.restore", createdAt: at, after: { records: [z] } },
    ],
    [
      "snapshot.restore after.snapshot.records",
      { id: "op1", kind: "snapshot.restore", createdAt: at, after: { snapshot: { records: [z] } } },
    ],
    [
      "snapshot.create metadata bundle",
      { id: "op1", kind: "snapshot.create", createdAt: at, metadata: { bundle: { records: [z] } } },
    ],
    [
      "a parked copy inside a payload",
      {
        id: "op1",
        kind: "record.delete",
        createdAt: at,
        memoryId: "mem_z",
        metadata: { parked: { record: z } },
      },
    ],
  ];
  for (const [label, entry] of cells)
    it(`f5 RED (c') predicate [${label}]: erasureDataCarriesOrg answers true`, () => {
      expect(erasureDataCarriesOrg([], [entry])).toBe(true);
    });
  it("f5 RED (c') predicate [a bundle deeper than the walk bound]: counts as carrying an organization (fail closed)", () => {
    let deep: Record<string, unknown> = { records: [] };
    for (let i = 0; i < ERASURE_BUNDLE_WALK_MAX_DEPTH + 1; i += 1) deep = { inner: deep }; // the fold's bound is writer C's (256); 64 levels is inside it
    expect(
      erasureDataCarriesOrg(
        [],
        [{ id: "op1", kind: "snapshot.restore", createdAt: at, after: deep }],
      ),
    ).toBe(true);
  });
  it("f5 CONTROL predicate: a bundle with org-less records carries none", () => {
    const { orgId: _o, ...plain } = z;
    void _o;
    expect(
      erasureDataCarriesOrg(
        [],
        [
          {
            id: "op1",
            kind: "snapshot.restore",
            createdAt: at,
            after: { records: [plain], snapshot: { records: [plain] } },
          },
        ],
      ),
    ).toBe(false);
  });
  for (const bundleOrg of [true, false] as const) {
    it(`f5 ${bundleOrg ? "RED (c') store" : "CONTROL store"} [file single-org] [${bundleOrg ? "an org-z record restored then deleted: its orgId is only in the restore entry" : "no orgId anywhere"}]: the single-organization gate answers ${!bundleOrg}`, async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38-l3-"));
      dirs.push(dir);
      const file = path.join(dir, "memory.json"),
        make = () =>
          new FileMemoryStore(file, { tenancy: "single-org", encryption: false } as never);
      if (bundleOrg) {
        const other = new InMemoryMemoryStore(),
          now = new Date().toISOString();
        await other.importPortableState({
          records: [{ ...z, sessionId: "session-z", metadata: {}, createdAt: now, updatedAt: now }],
          blocks: [],
          links: [],
          operations: [],
        } as never);
        await make().restoreSnapshot(
          (await other.exportSnapshot()) as never,
          { ...admin } as never,
        );
        expect(
          await make().delete("mem_z", { ...admin } as never),
          "fixture: the org-z record is deleted",
        ).toBe(true);
      }
      await make().put({ ...PLACE, content: `R1 ${TEXT}`, tags: [], importance: 0.5 } as never);
      expect(
        (await make().list(undefined, { allTenants: true } as never)).every(
          (record) => (record as { orgId?: string }).orgId === undefined,
        ),
        "fixture: no live record carries an orgId",
      ).toBe(true);
      expect(await erasureStoreSingleOrg(make())).toBe(!bundleOrg);
    });
  }
});
