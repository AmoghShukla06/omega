import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import {
  erasureCounts,
  erasureFactCounts,
  erasureIdentityOf,
  erasurePositivelyPlaced,
  erasureTagCopyHeld,
} from "./stores/memory-audit-erasure-copy.js";
import {
  erasureEntryWriteGuard,
  FileMemoryStore,
  type MemoryRecord,
  type MemoryStore,
} from "./stores/memory.js";

// v3.8 (lead steer 2, fi-security record 0537f419): F4 store-level "counted" cells (a) and (c), the F4 rule at four more sites (the verify
// predicate, the write guard's placement, the tag copy, the fact copy), and the empty-owner cells where the ERASED record's owner is "". Evidence class:
// deterministic fixtures through public entry points (put, a crafted document entry as an administrator's import of a crafted log would leave,
// verifiablyDeleteMemory) plus predicate cells on the shared helpers. No model, no network. Synthetic canaries only.
//
// F4: an organization of "" is handled exactly as a missing one under the one predicate: in a multi-tenant store (or one whose data carries an orgId) it is
// unknown, never equal to another "" or missing org, so the entry is counted and not written. Owner "" is no owner, never a wildcard.

const TEXT = "ZZV38_F4_SYNTH_CANARY private note";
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
async function file(
  tenancy: "multi-tenant" | "single-org",
): Promise<{ path: string; make: () => FileMemoryStore; single: () => FileMemoryStore }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38-f4-"));
  dirs.push(dir);
  const at = path.join(dir, "memory.json");
  return {
    path: at,
    make: () => new FileMemoryStore(at, { tenancy, encryption: false } as never),
    single: () => new FileMemoryStore(at, { tenancy: "single-org", encryption: false } as never),
  };
}

describe("F4 store-level counted cells (v3.8)", () => {
  for (const [label, tenancy, orgOf] of [
    ['(a) multi-tenant store, two records with orgId ""', "multi-tenant", ""],
    ["(a) multi-tenant store, two records with no orgId", "multi-tenant", undefined],
    ["(c) single-org store, a third record carries an orgId", "single-org", undefined],
  ] as const) {
    it(`f4 RED ${label}: the other record's entry quoting the erased text is byte-identical (not written)`, async () => {
      const opened = await file(tenancy);
      const writer = opened.single();
      const r1 = await writer.put({
        ...(orgOf === undefined ? {} : { orgId: orgOf }),
        ...PLACE,
        content: `R1 ${TEXT}`,
        tags: [],
        importance: 0.5,
      } as never);
      const r2 = await writer.put({
        ...(orgOf === undefined ? {} : { orgId: orgOf }),
        ...PLACE,
        sessionId: "session-a",
        content: "R2 own note",
        tags: [],
        importance: 0.5,
      } as never);
      if (label.startsWith("(c)"))
        await writer.put({
          orgId: "org-z",
          ...PLACE,
          sessionId: "session-z",
          content: "R3 carries an organization",
          tags: [],
          importance: 0.5,
        } as never);
      const doc = JSON.parse(await readFile(opened.path, "utf8")) as {
        operations: Array<Record<string, unknown>>;
      };
      const put = doc.operations.find((op) => op["memoryId"] === r2.id)!;
      const crafted = {
        id: "memop_crafted_v38_f4",
        kind: "record.update",
        createdAt: put["createdAt"],
        memoryId: r2.id,
        before: { ...(put["after"] as object), content: `R2 quotes R1 ${TEXT}` },
        after: { ...(put["after"] as object) },
      };
      doc.operations.push(crafted);
      await writeFile(opened.path, JSON.stringify(doc));
      const receipt = await verifiablyDeleteMemory(
        administrator(opened.make() as MemoryStore),
        r1.id,
        FAST,
      );
      const after = (await opened.make().listOperations({ allTenants: true } as never)).find(
        (op) => op.id === crafted.id,
      );
      expect
        .soft(JSON.stringify(after), "the other record's entry was written")
        .toBe(JSON.stringify(crafted));
      // OPEN (verify side, reported to the lead for writer B): the receipt reads verified:true here at REL, 946f9237, 521a7cdd and head (an unkeyed
      // store's verify does not compare another unproven-org record's log text). The write side (byte-identical) is pinned; the verified value is printed.
      if (process.env.OME69_F4_TABLE) console.log("F4_VERIFIED", label, receipt.verified);
    });
  }
});

describe('F4 at four more sites (v3.8): "" is handled exactly as a missing organization, and is unknown in a multi-tenant reading', () => {
  const at = "2026-11-27T00:00:00.000Z";
  const rec = (id: string, org: string | undefined, extra: Record<string, unknown> = {}) =>
    ({
      id,
      ...(org === undefined ? {} : { orgId: org }),
      ...PLACE,
      content: TEXT,
      tags: [],
      importance: 0.5,
      createdAt: at,
      updatedAt: at,
      ...extra,
    }) as unknown as MemoryRecord;
  for (const erasedOrg of ["", undefined, "org-a"] as const)
    for (const otherOrg of ["", undefined] as const) {
      const label = `erased org ${JSON.stringify(erasedOrg ?? null)}, other org ${JSON.stringify(otherOrg ?? null)}`;
      it(`f4 sites [${label}]: verify predicate counts, write placement refuses, tag copy held, fact copy counts; "" and missing agree`, () => {
        const erased = erasureIdentityOf(rec("mem_e", erasedOrg))!,
          other = erasureIdentityOf(rec("mem_o", otherOrg))!;
        const otherMissing = erasureIdentityOf(rec("mem_o", undefined))!,
          otherEmpty = erasureIdentityOf(rec("mem_o", ""))!;
        expect(
          erasureCounts(erased, other),
          "verify predicate: an unknown organization counts",
        ).toBe(true);
        expect(erasureCounts(erased, otherMissing)).toBe(erasureCounts(erased, otherEmpty));
        expect(
          erasurePositivelyPlaced(erased, other, true, false),
          "write placement (multi-tenant reading): an unknown organization is never a match",
        ).toBe(false);
        expect(erasurePositivelyPlaced(erased, otherMissing, true, false)).toBe(
          erasurePositivelyPlaced(erased, otherEmpty, true, false),
        );
        const tagged = rec("mem_o", otherOrg, { tags: ["mem_e"] });
        expect(
          erasureTagCopyHeld(rec("mem_e", erasedOrg), [rec("mem_e", erasedOrg), tagged]),
          "tag copy: a tag naming the erased id in an unknown-org record is held",
        ).toBe(true);
        expect(erasureFactCounts(erased, other), "fact copy: counted").toBe(true);
        expect(erasureFactCounts(erased, otherMissing)).toBe(erasureFactCounts(erased, otherEmpty));
      });
    }
});

describe('empty owner (v3.8): the ERASED record\'s owner is "", which is no owner and never a wildcard', () => {
  const at = "2026-11-27T00:00:00.000Z";
  const W = {
    scope: "workspace" as const,
    orgId: "org-a",
    workspaceId: "ws-a",
    agentId: "agent-a",
    sessionId: "session-a",
  };
  const snap = (owner: string | undefined) => ({
    id: "mem_eo",
    ...W,
    ...(owner === undefined ? {} : { ownerId: owner }),
    content: TEXT,
    tags: [],
    importance: 0.5,
    createdAt: at,
    updatedAt: at,
  });
  for (const erasedOwner of ["", undefined] as const) {
    it(`empty-owner guard [erased owner ${JSON.stringify(erasedOwner ?? null)}]: its own entry is written; an entry whose snapshot names owner-zz is not`, () => {
      const erased = snap(erasedOwner) as unknown as MemoryRecord;
      const log = [
        {
          id: "op1",
          kind: "record.put",
          createdAt: at,
          memoryId: "mem_eo",
          after: snap(erasedOwner),
        },
        {
          id: "op2",
          kind: "record.update",
          createdAt: at,
          memoryId: "mem_eo",
          before: snap("owner-zz"),
          after: snap(erasedOwner),
        },
      ];
      const guard = erasureEntryWriteGuard(
        {},
        "mem_eo",
        log,
        (id) => (id === "mem_eo" ? erased : undefined),
        () => [erased],
      );
      expect(log.map((entry) => guard(entry))).toEqual([true, false]);
    });
  }
  it("empty-owner store [file, multi-tenant, workspace record with no owner]: a crafted entry naming owner-zz stays byte-identical, verified:false", async () => {
    const opened = await file("multi-tenant");
    const ana = await opened
      .make()
      .put({ ...W, content: TEXT, tags: [], importance: 0.5 } as never);
    const doc = JSON.parse(await readFile(opened.path, "utf8")) as {
      operations: Array<Record<string, unknown>>;
    };
    const put = doc.operations.find((op) => op["memoryId"] === ana.id)!;
    const { orgId: _o, ...logged } = { ...(put["after"] as Record<string, unknown>) };
    void _o;
    const crafted = {
      id: "memop_crafted_v38_eo",
      kind: "record.update",
      createdAt: put["createdAt"],
      memoryId: ana.id,
      before: { ...logged, ownerId: "owner-zz" },
      after: { ...logged },
    };
    doc.operations.push(crafted);
    await writeFile(opened.path, JSON.stringify(doc));
    const receipt = await verifiablyDeleteMemory(
      administrator(opened.make() as MemoryStore),
      ana.id,
      FAST,
    );
    const ops = await opened.make().listOperations({ allTenants: true } as never);
    expect
      .soft(
        JSON.stringify(ops.find((op) => op.id === crafted.id)),
        "an owner-zz entry was written by the erase of an owner-less record",
      )
      .toBe(JSON.stringify(crafted));
    expect
      .soft(
        JSON.stringify(ops.filter((op) => op.id !== crafted.id)),
        "the record's own entries are scrubbed",
      )
      .not.toContain(TEXT);
    expect.soft(receipt.verified).toBe(false);
  });
});
