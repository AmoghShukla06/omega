import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { erasureEntryWriteGuard, FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";

// v3.8 writer H4 (#18446), fi-security 57657cd9 R1: the owner in the placing `before` is compared EXACTLY ("" or missing equals only "" or missing,
// never a non-empty owner; 2db07e34: "Owner \"\" is never a wildcard"). By scope (Q2 condition 2): user scope, the owner IS the bound id, so it must be
// non-empty on both sides and equal, else COUNT; workspace (or another non-user) scope, the scope's own id must be non-empty and equal and the owner is
// compared exactly. PAIRED NEGATIVES: the owner non-empty on ONE side only (the placing delete's `before`, or the record's own entries), both directions,
// user and workspace scope: the entry whose owner differs stays COUNTED, byte-identical, and the receipt reads verified:false. CONTROLS: the same fixture
// with the owner equal on both sides ("" on both in workspace scope, the C4 restore-erased-scrub shape; "owner-a" on both) places and verifies true.
// The one side is made by a crafted edit of the store's own log (the store file is trusted, outside the threat model; 57657cd9 residual): every such
// cell fails closed. Evidence class: deterministic fixtures through public entry points (put, delete, listOperations, verifiablyDeleteMemory) plus that
// one log edit. No model, no network. Synthetic canaries only.

const CANARY = "ZZV38H4_OWNER_SYNTH_CANARY";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file-plain";
type Store = InMemoryMemoryStore | FileMemoryStore;
type Scope = "user" | "workspace";
type Side = "owner on the placing before only" | "owner on the record's entries only";
type Op = Record<string, unknown> & {
  id: string;
  kind: string;
  memoryId?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
};

async function open(
  kind: Kind,
): Promise<{ handle: () => Store; edit: (change: (ops: Op[]) => void) => Promise<void> }> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore({ tenancy: "single-org" } as never);
    return {
      handle: () => store,
      edit: async (change) => {
        change((store as unknown as { operations: Op[] }).operations);
      },
    };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38h4-owner-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return {
    handle: () => new FileMemoryStore(file, { tenancy: "single-org", encryption: false } as never),
    edit: async (change) => {
      const doc = JSON.parse(await readFile(file, "utf8")) as { operations: Op[] };
      change(doc.operations);
      await writeFile(file, JSON.stringify(doc));
    },
  };
}
const placeOf = (scope: Scope, owner: string | undefined) =>
  scope === "user"
    ? { scope: "user" as const, ownerId: owner ?? "owner-a" }
    : {
        scope: "workspace" as const,
        workspaceId: "w",
        ...(owner === undefined ? {} : { ownerId: owner }),
      };
const without = (
  value: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined => {
  if (value === undefined) return undefined;
  const { [key]: _gone, ...rest } = value;
  return rest;
};
const rows = async (store: Store) =>
  (await store.listOperations({ limit: 10_000 } as never))
    .map((op) => JSON.stringify(op))
    .filter((op) => op.includes(CANARY));

/**
 * Bo put and plainly deleted in a single-org store with no organization anywhere (the gate passes). `side` makes the owner non-empty on one side only:
 * - "owner on the placing before only": Bo's entries hold no owner ("" in workspace scope; in user scope his record.put `after` loses its ownerId), and
 *   his delete's `before` names one (workspace: "owner-x" added; user: owner-a kept);
 * - "owner on the record's entries only": Bo's entries hold owner-a, and his delete's `before` names none (its ownerId removed).
 */
async function fixture(
  kind: Kind,
  scope: Scope,
  side: Side | "control: owner equal and empty" | "control: owner equal (owner-a)",
): Promise<{ handle: () => Store; id: string }> {
  const { handle, edit } = await open(kind);
  await handle().put({
    ...placeOf(scope, "owner-c"),
    kind: "working",
    importance: 0.4,
    tags: [],
    content: "Cy waters the ferns",
  } as never);
  const owner =
    side === "control: owner equal and empty" ||
    (side === "owner on the placing before only" && scope === "workspace")
      ? undefined
      : "owner-a";
  const bo = await handle().put({
    ...placeOf(scope, owner),
    kind: "working",
    importance: 0.4,
    tags: [],
    content: `Bo keeps ${CANARY}`,
  } as never);
  expect(await handle().delete(bo.id), "fixture: the plain delete").toBe(true);
  if (side === "owner on the placing before only")
    await edit((ops) => {
      if (scope === "workspace") {
        const at = ops.findIndex((op) => op.memoryId === bo.id && op.kind === "record.delete");
        ops[at] = { ...ops[at]!, before: { ...ops[at]!.before!, ownerId: "owner-x" } };
      } else {
        const at = ops.findIndex((op) => op.memoryId === bo.id && op.kind === "record.put");
        ops[at] = { ...ops[at]!, after: without(ops[at]!.after, "ownerId")! };
      }
    });
  if (side === "owner on the record's entries only")
    await edit((ops) => {
      const at = ops.findIndex((op) => op.memoryId === bo.id && op.kind === "record.delete");
      ops[at] = { ...ops[at]!, before: without(ops[at]!.before, "ownerId")! };
    });
  return { handle, id: bo.id };
}

describe("57657cd9 R1 (v3.8 H4): the owner compared exactly; one side only stays counted, bytes identical, verified:false", () => {
  for (const kind of ["inmemory", "file-plain"] as const)
    for (const scope of ["user", "workspace"] as const)
      for (const side of [
        "owner on the placing before only",
        "owner on the record's entries only",
      ] as const) {
        it(`h4 owner pair [${kind}] [${scope}] [${side}]: Bo's record.put byte-identical, counted, verified:false`, async () => {
          const { handle, id } = await fixture(kind, scope, side);
          const pre = await rows(handle()),
            put = pre.find((row) => row.includes('"kind":"record.put"'));
          expect(put, "fixture: Bo's record.put holds his text").toBeDefined();
          const receipt = await verifiablyDeleteMemory(handle(), id, FAST);
          const post = await rows(handle());
          expect
            .soft(post, "the record.put whose owner differs from the placing before was written")
            .toContain(put);
          if (scope === "user" && side === "owner on the record's entries only")
            expect
              .soft(
                pre.filter((row) => !post.includes(row)),
                "an unplaced user-scoped id (no owner in the placing before) had an entry written",
              )
              .toEqual([]);
          expect
            .soft(receipt.verified, "verified:true while Bo's record.put holds his text")
            .toBe(false);
        });
      }
  for (const kind of ["inmemory", "file-plain"] as const)
    for (const [scope, control] of [
      ["workspace", "control: owner equal and empty"],
      ["workspace", "control: owner equal (owner-a)"],
      ["user", "control: owner equal (owner-a)"],
    ] as const) {
      it(`h4 owner control [${kind}] [${scope}] [${control}]: Bo's own delete places: no text left, verified:true`, async () => {
        const { handle, id } = await fixture(kind, scope, control);
        expect(
          (await rows(handle())).length,
          "fixture: Bo's entries hold his text",
        ).toBeGreaterThan(0);
        expect.soft((await verifiablyDeleteMemory(handle(), id, FAST)).verified).toBe(true);
        expect.soft(await rows(handle())).toEqual([]);
      });
    }
});

describe("57657cd9 R1 (v3.8 H4): the guard unit, [no organization] [single-org], owner on one side only", () => {
  const at = "2026-11-28T00:00:00.000Z";
  const snap = (scope: Scope, owner: string | undefined) => ({
    id: "mem_h4o",
    ...placeOf(scope, owner),
    ...(scope === "user" && owner === undefined ? { ownerId: undefined } : {}),
    content: `Bo keeps ${CANARY}`,
    tags: [],
    importance: 0.5,
    createdAt: at,
    updatedAt: at,
  });
  const log = (entries: Record<string, unknown> | undefined, placing: Record<string, unknown>) => [
    {
      id: "op1",
      kind: "record.put",
      createdAt: at,
      memoryId: "mem_h4o",
      after: JSON.parse(JSON.stringify(entries)) as unknown,
    },
    {
      id: "op2",
      kind: "record.delete",
      createdAt: at,
      memoryId: "mem_h4o",
      before: JSON.parse(JSON.stringify(placing)) as unknown,
    },
  ];
  const cases: Array<[string, ReturnType<typeof log>, boolean]> = [
    [
      "workspace, owner on the placing before only",
      log(snap("workspace", undefined), snap("workspace", "owner-x")),
      false,
    ],
    [
      "workspace, owner on the entries only",
      log(snap("workspace", "owner-a"), snap("workspace", undefined)),
      false,
    ],
    [
      "user, owner on the placing before only",
      log(snap("user", undefined), snap("user", "owner-a")),
      false,
    ],
    [
      "user, owner on the entries only (the placing before names no bound id: unplaced)",
      log(snap("user", "owner-a"), snap("user", undefined)),
      false,
    ],
    [
      'control: workspace, owner "" on both',
      log(snap("workspace", undefined), snap("workspace", undefined)),
      true,
    ],
    [
      "control: workspace, owner-a on both",
      log(snap("workspace", "owner-a"), snap("workspace", "owner-a")),
      true,
    ],
    ["control: user, owner-a on both", log(snap("user", "owner-a"), snap("user", "owner-a")), true],
  ];
  for (const [label, entries, placed] of cases)
    it(`h4 owner guard [${label}]: the record.put ${placed ? "is written" : "stays refused"}`, () => {
      const guard = erasureEntryWriteGuard(
        { tenancy: "single-org" },
        "mem_h4o",
        entries,
        () => undefined,
        () => [],
      );
      expect(guard(entries[0]!)).toBe(placed);
    });
});
