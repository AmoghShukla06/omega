import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { erasureEntryWriteGuard, FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";

// v3.8 writer H3 (#18379), fi-security 3a107e45 Q2 condition 4: the PAIRED NEGATIVES of the cells that move from "counted" to "placed -> write /
// verified:true" (memory-erasure-v38e-v3 inmemory unproven x6 + guard unit x1, memory-restore-erased-scrub C4 x8, memory-keyed-on-durability-sites x2).
// The same fixture as the moved cells (a record put, plainly deleted, then erased in a single-org store with no organization anywhere), with the placing
// delete made unprovable: (a) its `before` absent, (b) an import-marked delete newer than it, (c) a newer delete of another organization's record under
// the same id, (d) a newer delete of another owner's record (single-org): the older holder's entries are not read past it. Each stays COUNTED: the entries
// that held the text before the erase are byte-identical after it, and the receipt reads verified:false. Evidence class: deterministic fixtures through the
// public entry points (put, delete, importPortableState, verifiablyDeleteMemory) plus one crafted log edit for (a). Synthetic canaries only.

const BO = "Bo keeps ZZV38H3_PAIR_SYNTH_CANARY";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = {
  scope: "workspace" as const,
  workspaceId: "w",
  kind: "working" as const,
  importance: 0.4,
  tags: [] as string[],
};
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file-plain";
type Store = InMemoryMemoryStore | FileMemoryStore;
type Variant =
  | "before absent"
  | "import-marked newer delete"
  | "org-b newer delete"
  | "another owner's newer delete";

async function open(kind: Kind): Promise<{ handle: () => Store; file?: string }> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore({ tenancy: "single-org" } as never);
    return { handle: () => store };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38h3-pairs-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return {
    handle: () => new FileMemoryStore(file, { tenancy: "single-org", encryption: false } as never),
    file,
  };
}
const held = async (store: Store) =>
  (await store.listOperations({ limit: 10_000 } as never))
    .map((op) => JSON.stringify(op))
    .filter((op) => op.includes(BTEXT()));
const BTEXT = (): string => "ZZV38H3_PAIR_SYNTH_CANARY";

/** The moved cells' fixture: Bo put, plainly deleted; then the variant makes his own delete unable to place the id. */
async function fixture(kind: Kind, variant: Variant): Promise<{ handle: () => Store; id: string }> {
  const { handle, file } = await open(kind);
  await handle().put({ ...base, content: "Cy waters the ferns" } as never);
  const bo = await handle().put({ ...base, ownerId: "owner-a", content: BO } as never);
  const put = (await handle().listOperations({ limit: 100 } as never)).find(
    (op) => op.memoryId === bo.id && op.kind === "record.put",
  )!;
  expect(await handle().delete(bo.id)).toBe(true);
  const now = new Date().toISOString();
  if (variant === "before absent") {
    if (kind === "inmemory") {
      const ops = (handle() as unknown as { operations: Array<Record<string, unknown>> })
        .operations;
      const at = ops.findIndex((op) => op.memoryId === bo.id && op.kind === "record.delete");
      ops[at] = {
        id: ops[at]!.id,
        kind: "record.delete",
        createdAt: ops[at]!.createdAt,
        memoryId: bo.id,
      };
    } else {
      const doc = JSON.parse(await readFile(file!, "utf8")) as {
        operations: Array<Record<string, unknown>>;
      };
      const at = doc.operations.findIndex(
        (op) => op.memoryId === bo.id && op.kind === "record.delete",
      );
      doc.operations[at] = {
        id: doc.operations[at]!.id,
        kind: "record.delete",
        createdAt: doc.operations[at]!.createdAt,
        memoryId: bo.id,
      };
      await writeFile(file!, JSON.stringify(doc));
    }
  }
  if (variant === "import-marked newer delete")
    await handle().importPortableState({
      records: [],
      blocks: [],
      links: [],
      operations: [
        {
          id: "memop_h3_pair_imported_delete",
          kind: "record.delete",
          createdAt: now,
          memoryId: bo.id,
          before: (put as { after?: unknown }).after,
        },
      ],
    } as never);
  if (variant === "org-b newer delete" || variant === "another owner's newer delete") {
    const other =
      variant === "org-b newer delete"
        ? { orgId: "org-b", ownerId: "owner-b" }
        : { ownerId: "owner-b" };
    await handle().importPortableState({
      records: [
        {
          id: bo.id,
          ...base,
          ...other,
          content: "another holder's note",
          metadata: {},
          createdAt: now,
          updatedAt: now,
        },
      ],
      blocks: [],
      links: [],
      operations: [],
    } as never);
    expect(
      await handle().delete(bo.id, {
        allTenants: true,
        actor: { userId: "fixture-administrator" },
      } as never),
    ).toBe(true);
  }
  return { handle, id: bo.id };
}

describe("3a107e45 Q2 condition 4 (v3.8 H3): paired negatives of the own-delete placement stay counted, bytes unchanged, verified:false", () => {
  for (const kind of ["inmemory", "file-plain"] as const)
    for (const variant of [
      "before absent",
      "import-marked newer delete",
      "org-b newer delete",
      "another owner's newer delete",
    ] as const) {
      it(`h3 pair [${kind}] [${variant}]: Bo's own entries byte-identical, verified:false`, async () => {
        const { handle, id } = await fixture(kind, variant);
        const pre = await held(handle());
        expect(pre.length, "fixture: Bo's entries hold his text").toBeGreaterThan(0);
        const receipt = await verifiablyDeleteMemory(
          new Proxy(handle(), {
            get(inner, key) {
              if (key === "delete")
                return (target: string, o: object) =>
                  inner.delete(target, {
                    ...o,
                    allTenants: true,
                    actor: { userId: "fixture-administrator" },
                  } as never);
              if (key === "list")
                return (scope: never) => inner.list(scope, { allTenants: true } as never);
              const value = Reflect.get(inner, key);
              return typeof value === "function" ? value.bind(inner) : value;
            },
          }) as never,
          id,
          FAST,
        );
        const post = await held(handle());
        expect
          .soft(
            pre.filter((entry) => !post.includes(entry)).length,
            "an entry the placing delete could not prove was written",
          )
          .toBe(0);
        expect.soft(receipt.verified, "verified:true while Bo's entries hold his text").toBe(false);
      });
    }
  // The paired control (the moved cells' direction): the same fixture with no variant places the id and verifies true.
  for (const kind of ["inmemory", "file-plain"] as const)
    it(`h3 pair control [${kind}]: Bo's own delete places: no text left, verified:true`, async () => {
      const { handle } = await open(kind);
      const bo = await handle().put({ ...base, ownerId: "owner-a", content: BO } as never);
      expect(await handle().delete(bo.id)).toBe(true);
      expect((await verifiablyDeleteMemory(handle(), bo.id, FAST)).verified).toBe(true);
      expect(await held(handle())).toEqual([]);
    });
});

describe("3a107e45 Q2 condition 4 (v3.8 H3): the guard unit's paired negatives ([no organization] [single-org])", () => {
  const at = "2026-11-27T00:00:00.000Z",
    snap = {
      id: "mem_v3e",
      scope: "session",
      ownerId: "owner-a",
      workspaceId: "ws-a",
      agentId: "agent-a",
      sessionId: "session-a",
      content: BO,
      tags: [],
      importance: 0.5,
      createdAt: at,
      updatedAt: at,
    };
  const log = (
    last: Record<string, unknown> | undefined,
    extra: Array<Record<string, unknown>> = [],
  ) => [
    { id: "op1", kind: "record.put", createdAt: at, memoryId: "mem_v3e", after: snap },
    {
      id: "op2",
      kind: "record.update",
      createdAt: at,
      memoryId: "mem_v3e",
      before: snap,
      after: { ...snap, tags: ["x"] },
    },
    {
      id: "op3",
      kind: "record.delete",
      createdAt: at,
      memoryId: "mem_v3e",
      ...(last === undefined ? {} : last),
    },
    ...extra,
  ];
  const cases: Array<[string, ReturnType<typeof log>]> = [
    ["op3 before absent (a redacted stub)", log({ metadata: { redacted: true } })],
    ["op3 import-marked", log({ before: snap, metadata: { omegaImportedEntry: true } })],
    [
      "a newer delete of an org-b record under the id",
      log({ before: snap }, [
        {
          id: "op4",
          kind: "record.delete",
          createdAt: at,
          memoryId: "mem_v3e",
          before: { ...snap, orgId: "org-b", ownerId: "owner-b" },
        },
      ]),
    ],
  ];
  for (const [label, entries] of cases)
    it(`h3 guard pair [${label}]: the put, the update and the delete stay refused`, () => {
      const guard = erasureEntryWriteGuard(
        { tenancy: "single-org" },
        "mem_v3e",
        entries,
        () => undefined,
        () => [],
      );
      expect(entries.slice(0, 3).map((entry) => guard(entry))).toEqual([false, false, false]);
    });
});
