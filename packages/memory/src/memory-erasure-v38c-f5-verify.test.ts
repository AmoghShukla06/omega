import { describe, expect, it } from "vitest";
import {
  ERASURE_BUNDLE_WALK_MAX_DEPTH,
  ERASURE_BUNDLE_WALK_MAX_NODES,
  erasureNestedDataCarriesOrg,
} from "./internal/erasure-bundle-orgs.js";
import { erasureDataCarriesOrg } from "./stores/memory-audit-erasure-copy.js";
import { erasureEntryWriteGuard, type MemoryRecord } from "./stores/memory.js";

// v3.8c item 4 (adversarial verify of F5, fi-security ca4024d9): each shape tries to make the single-organization exception fire while
// an organization hides inside a logged bundle. Every one must fail closed: the guard does not write X's org-less entry. Guard cells use the
// exported write guard over live records and a crafted log in the core shape, as the v3.7 s4 REDs do; walk cells call the bundle walk
// directly at its stated bounds. Evidence class: deterministic synthetic fixtures; no model, no network.

const at = "2026-11-27T00:00:00.000Z";
const TEXT = "ZZV38C_F5_VERIFY_SYNTH_CANARY private note";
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
const zed = (org: unknown = "org-z") => ({
  id: "mem_z",
  ...PLACE,
  orgId: org,
  content: "org-z note",
  createdAt: at,
  updatedAt: at,
});
/** The same record with `orgId` set to exactly `org` (no default: `undefined` stays undefined). */
const zedAs = (org: unknown) => ({ ...zed(), orgId: org });
const bundle = (records: unknown, operations: unknown[] = []) => ({
  id: "memb_v",
  fingerprint: "v",
  exportedAt: at,
  snapshot: { id: "snap_v", createdAt: at, records: [] },
  records,
  blocks: [],
  links: [],
  operations,
});
const restoreOf = (after: unknown) => ({
  id: "op-restore",
  kind: "snapshot.restore",
  createdAt: at,
  after,
});
const held = [rec("mem_e"), rec("mem_x")];
/** Whether the guard writes X's entry (which cites E) when E is erased, on a store configured single-org, with `extra` log entries and `records`. */
const writes = (extra: readonly object[], records: readonly unknown[] = held): boolean => {
  const byId = new Map(held.map((record) => [record.id, record]));
  const x = entryOf("mem_x", "mem_e"),
    log = [...extra, x]; // the hidden entry is logged BEFORE X's put: a restore logged after it would drop X by the L10 rule, org or not
  return erasureEntryWriteGuard(
    { tenancy: "single-org" },
    "mem_e",
    log,
    (key) => byId.get(key),
    () => records,
  )(x);
};

describe("v3.8c item 4: an org hidden in a logged bundle never opens the single-org exception", () => {
  it("control: no org anywhere: the live-to-live exception writes X's entry (REL parity, 7d30adbf (b))", () => {
    expect(writes([])).toBe(true);
    expect(writes([restoreOf(bundle([zedAs(undefined)]))]), "an absent nested orgId").toBe(true);
    expect(writes([restoreOf(bundle([zedAs(null)]))]), "a null nested orgId").toBe(true);
    expect(writes([restoreOf(bundle([zed("")]))]), 'a nested orgId "" is missing (FISEC-F4)').toBe(
      true,
    );
  });

  const shapes: readonly [string, () => object][] = [
    ["nested records array", () => restoreOf(bundle([zed()]))],
    ["arrays of arrays", () => restoreOf(bundle([[[[zed()]]]]))],
    [
      "restore of a restore of a restore",
      () => restoreOf(bundle([], [restoreOf(bundle([], [restoreOf(bundle([zed()]))]))])),
    ],
    [
      "snapshot.create version snapshot",
      () => ({
        id: "op-c",
        kind: "snapshot.create",
        createdAt: at,
        after: { id: "s", createdAt: at, records: [zed()] },
      }),
    ],
    [
      "snapshot.* payload field (after.snapshot.records)",
      () => restoreOf({ ...bundle([]), snapshot: { id: "s", records: [zed()] } }),
    ],
    [
      "entry metadata payload",
      () => ({ ...restoreOf(bundle([])), metadata: { bundle: bundle([zed()]) } }),
    ],
    [
      "parked copy held by an entry (before.record)",
      () => ({
        id: "op-d",
        kind: "record.delete",
        createdAt: at,
        memoryId: "mem_z",
        before: { id: "mem_z", record: zed() },
      }),
    ],
    ["non-string orgId (number)", () => restoreOf(bundle([zed(7)]))],
    ["non-string orgId (object)", () => restoreOf(bundle([zed({ id: "org-z" })]))],
    ["orgId of whitespace", () => restoreOf(bundle([zed(" ")]))],
    [
      "non-enumerable orgId",
      () =>
        restoreOf(
          bundle([
            Object.defineProperty({ ...zedAs(undefined) }, "orgId", {
              value: "org-z",
              enumerable: false,
            }),
          ]),
        ),
    ],
    [
      "a getter record (accessor orgId)",
      () =>
        restoreOf(
          bundle([
            Object.defineProperty({ ...zedAs(undefined) }, "orgId", {
              get: () => "org-z",
              enumerable: true,
            }),
          ]),
        ),
    ],
    [
      "a getter that hides the records array",
      () =>
        restoreOf(
          Object.defineProperty({ ...bundle([]) }, "records", {
            get: () => [zed()],
            enumerable: true,
          }),
        ),
    ],
    [
      "a getter that reports no org",
      () =>
        restoreOf(
          bundle([
            Object.defineProperty({ ...zedAs(undefined) }, "orgId", {
              get: () => undefined,
              enumerable: true,
            }),
          ]),
        ),
    ],
    ["a transparent Proxy record", () => restoreOf(bundle([new Proxy(zed(), {})]))],
    [
      "a Proxy record that hides orgId",
      () =>
        restoreOf(
          bundle([
            new Proxy(zed(), {
              ownKeys: () => ["id"],
              getOwnPropertyDescriptor: (target, key) =>
                key === "orgId" ? undefined : Reflect.getOwnPropertyDescriptor(target, key),
            }),
          ]),
        ),
    ],
    ["a Proxy records array", () => restoreOf(bundle(new Proxy([zed()], {})))],
    [
      "a Proxy whose traps throw",
      () =>
        restoreOf(
          bundle([
            new Proxy(
              {},
              {
                ownKeys: () => {
                  throw new Error("trap");
                },
              },
            ),
          ]),
        ),
    ],
    ["a Map of records (non-JSON)", () => restoreOf(bundle(new Map([["mem_z", zed()]])))],
    ["a Set of records (non-JSON)", () => restoreOf(bundle(new Set([zed()])))],
    [
      "a class instance record",
      () => restoreOf(bundle([Object.assign(new (class Rec {})(), zedAs(undefined))])),
    ],
    [
      "an Object.create(record) holding the org on its prototype",
      () => restoreOf(bundle([Object.create(zed())])),
    ],
    [
      "a Date carrying an orgId",
      () => restoreOf(bundle([Object.assign(new Date(0), { orgId: "org-z" })])),
    ],
    [
      "a function value carrying a record",
      () => restoreOf(bundle([Object.assign(() => undefined, { record: zed() })])),
    ],
    ["a bigint value", () => restoreOf(bundle([{ ...zedAs(undefined), size: 1n }]))],
    ["a symbol value", () => restoreOf(bundle([{ ...zedAs(undefined), tag: Symbol("t") }]))],
    [
      "a record under a symbol key",
      () => restoreOf({ ...bundle([]), [Symbol("hidden")]: [zed()] }),
    ],
    [
      "a cycle that holds an org",
      () => {
        const loop: Record<string, unknown> = { records: [] };
        loop["self"] = loop;
        (loop["records"] as unknown[]).push(zed());
        return restoreOf(loop);
      },
    ],
    [
      "a bundle at the node bound + 1 (no org inside)",
      () => restoreOf({ records: new Array(ERASURE_BUNDLE_WALK_MAX_NODES).fill(0) }),
    ],
    [
      "a bundle past the depth bound (no org inside)",
      () => {
        let deep: object = {};
        for (let i = 0; i <= ERASURE_BUNDLE_WALK_MAX_DEPTH; i += 1) deep = { a: deep };
        return restoreOf(deep);
      },
    ],
  ];
  for (const [label, shape] of shapes) {
    it(`fails closed: ${label}`, { timeout: 60_000 }, () => {
      expect(
        writes([shape()]),
        `F5 verify: ${label} let the single-org exception write an org-less entry`,
      ).toBe(false);
    });
  }

  it("fails closed: the org sits inside a parked or live record's nested data (records side)", () => {
    expect(
      writes([], [...held, { id: "mem_p", record: { id: "mem_p", metadata: { copy: zed() } } }]),
    ).toBe(false);
    expect(
      writes([], [...held, new Proxy(rec("mem_q"), {})]),
      "a Proxy record among the held records",
    ).toBe(false);
  });

  it("erasureDataCarriesOrg reads one-shot iterables once and still finds a nested org", () => {
    function* once(values: readonly unknown[]) {
      yield* values;
    }
    expect(
      erasureDataCarriesOrg(
        once(held),
        once([entryOf("mem_x", "mem_e"), restoreOf(bundle([zed()]))]),
      ),
    ).toBe(true);
    expect(erasureDataCarriesOrg(once(held), once([entryOf("mem_x", "mem_e")]))).toBe(false);
  });

  it("the stated bounds: exactly at the node and depth bounds with no org reads as no org; one past reads as an org", {
    timeout: 120_000,
  }, () => {
    expect(
      erasureNestedDataCarriesOrg([new Array(ERASURE_BUNDLE_WALK_MAX_NODES - 2).fill(0)]),
      "array + elements + length = the bound",
    ).toBe(false);
    expect(
      erasureNestedDataCarriesOrg([new Array(ERASURE_BUNDLE_WALK_MAX_NODES - 1).fill(0)]),
      "one past the node bound",
    ).toBe(true);
    const chain = (levels: number): object => {
      let deep: object = {};
      for (let i = 0; i < levels; i += 1) deep = { a: deep };
      return deep;
    };
    expect(
      erasureNestedDataCarriesOrg([chain(ERASURE_BUNDLE_WALK_MAX_DEPTH)]),
      "the innermost object at the depth bound",
    ).toBe(false);
    expect(
      erasureNestedDataCarriesOrg([chain(ERASURE_BUNDLE_WALK_MAX_DEPTH + 1)]),
      "one level past the depth bound",
    ).toBe(true);
    const shared = { a: 1 };
    expect(
      erasureNestedDataCarriesOrg([{ x: shared, y: shared, z: [shared, shared] }]),
      "a shared reference is walked once and holds no org",
    ).toBe(false);
  });

  it("the walk runs no getter and no Proxy trap of the values it reads", () => {
    let ran = 0;
    const getter = Object.defineProperty({}, "orgId", {
      get: () => {
        ran += 1;
        return undefined;
      },
      enumerable: true,
    });
    const proxy = new Proxy(
      {},
      {
        get: () => {
          ran += 1;
          return undefined;
        },
        ownKeys: () => {
          ran += 1;
          return [];
        },
        getOwnPropertyDescriptor: () => {
          ran += 1;
          return undefined;
        },
        getPrototypeOf: () => {
          ran += 1;
          return null;
        },
      },
    );
    expect(erasureNestedDataCarriesOrg([getter], [proxy])).toBe(true);
    expect(ran, "a getter or trap ran").toBe(0);
  });
});
