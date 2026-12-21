import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3.8c RED (c') (fi-security F5, record ca4024d9; review 18164 F5; ruling 7d30adbf condition 1): a store configured single-org whose
// only org-bearing data sits INSIDE a logged snapshot bundle (the nested records of a snapshot.restore / snapshot.create entry, a parked copy
// held by a log entry, a snapshot.* payload field, a restore inside a restored bundle) must not open the single-organization exception: an
// erase of an org-less record leaves another live org-less same-scope record's entries byte-identical, and the receipt reads verified:false.
// Controls: no org anywhere (and a nested orgId "" = missing): the other record's entries are scrubbed and the receipt verifies (REL parity);
// an org in a live record: fail closed (already holds at 521a7cdd).
// Evidence class: deterministic synthetic fixtures through public entry points only (importPortableState, exportSnapshot, restoreSnapshot,
// put/update/delete, redactMemoryOperations, verifiablyDeleteMemory). No model, no network. Synthetic canary text only.

const CONTENT = "Ana V38C_F5_SYNTH_CANARY private note";
const owner = "owner-a";
const at = "2026-11-27T00:00:00.000Z";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Store = InMemoryMemoryStore | FileMemoryStore;
type RecordInput = Parameters<MemoryStore["put"]>[0];
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Entry = "E1 verifiablyDeleteMemory" | "E2 delete+redactMemoryOperations";
const entries: readonly Entry[] = ["E1 verifiablyDeleteMemory", "E2 delete+redactMemoryOperations"];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Opened {
  readonly store: Store;
  log(): Promise<MemoryOperation[]>;
}

async function open(kind: Kind): Promise<Opened> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore({ tenancy: "single-org" });
    return { store, log: () => store.listOperations() };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38c-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const handle = () =>
    new FileMemoryStore(
      file,
      kind === "file-plain"
        ? { tenancy: "single-org", encryption: false }
        : { tenancy: "single-org" },
    );
  return { store: handle(), log: () => handle().listOperations() }; // the log as stored: read back through a fresh handle on the file
}

/** A raw store used by an administrator: it lists and deletes across tenants. */
function administrator(store: Store): MemoryStore {
  return new Proxy(store as MemoryStore, {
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

async function erase(
  entry: Entry,
  store: Store,
  id: string,
): Promise<MemoryDeletionReceipt | undefined> {
  if (entry === "E1 verifiablyDeleteMemory")
    return verifiablyDeleteMemory(administrator(store), id, { verifyAttempts: 1 });
  expect(await store.delete(id, { redactContent: true, ...admin }), "fixture: the E2 delete").toBe(
    true,
  );
  await store.redactMemoryOperations(id, { includeLinks: true });
  return undefined;
}

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const user = (content: string, metadata?: Record<string, unknown>): RecordInput =>
  ({
    ownerId: owner,
    scope: "user" as const,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as RecordInput;

/** E (Ana, the erased record) and X (a live same-scope org-less record whose put quotes E's text and names E's id), X then updated clean. */
async function seedPair(store: Store) {
  const ana = await store.put(user(CONTENT));
  const quoter = await store.put(
    user("Bo quotes Ana", { quote: { memoryId: ana.id, field: "content", text: CONTENT } }),
  );
  await store.update(quoter.id, { metadata: { plain: true } }, { ...admin });
  return { ana, quoter };
}

/** A record of another organization, as a bundle or a snapshot holds it (nested, never live here). `org` "" is the missing-org control. */
const zed = (org: string): Record<string, unknown> => ({
  id: "mem_v38c_zed",
  orgId: org,
  ownerId: "owner-z",
  scope: "user",
  content: "An unrelated org-z note",
  tags: [],
  importance: 0.5,
  createdAt: at,
  updatedAt: at,
});
const bundleOf = (org: string): Record<string, unknown> => ({
  id: "memb_v38c",
  fingerprint: "v38c",
  exportedAt: at,
  snapshot: { id: "snap_v38c", createdAt: at, records: [], blocks: [], fingerprint: "v38c" },
  records: [zed(org)],
  blocks: [],
  links: [],
  operations: [],
});

/** Each place a logged entry can hide an organization below its top level. None names a live record, and no top-level orgId is set. */
const hiding: readonly [string, (org: string) => Record<string, unknown>][] = [
  [
    "snapshot.restore bundle (after.records[])",
    (org) => ({ kind: "snapshot.restore", after: bundleOf(org) }),
  ],
  [
    "snapshot.restore version snapshot (before.records[])",
    (org) => ({
      kind: "snapshot.restore",
      before: { id: "snap_b", createdAt: at, records: [zed(org)], blocks: [], fingerprint: "b" },
      after: bundleOf(""),
    }),
  ],
  [
    "snapshot.create (after.records[])",
    (org) => ({
      kind: "snapshot.create",
      after: { id: "snap_c", createdAt: at, records: [zed(org)], blocks: [], fingerprint: "c" },
    }),
  ],
  [
    "snapshot.* payload field (after.snapshot.records[])",
    (org) => ({
      kind: "snapshot.restore",
      after: {
        ...bundleOf(""),
        snapshot: {
          id: "snap_p",
          createdAt: at,
          records: [zed(org)],
          blocks: [],
          fingerprint: "p",
        },
      },
    }),
  ],
  [
    "parked copy held by a log entry (before.record)",
    (org) => ({
      kind: "record.delete",
      memoryId: "mem_v38c_zed",
      before: { id: "mem_v38c_zed", record: zed(org) },
    }),
  ],
  [
    "restore of a restore (after.operations[].after.records[])",
    (org) => ({
      kind: "snapshot.restore",
      after: {
        ...bundleOf(""),
        operations: [
          { id: "op_inner", kind: "snapshot.restore", createdAt: at, after: bundleOf(org) },
        ],
      },
    }),
  ],
];

async function plant(
  opened: Opened,
  shape: (org: string) => Record<string, unknown>,
  org: string,
): Promise<void> {
  const forged = {
    id: "op_v38c_forged",
    createdAt: at,
    ...shape(org),
  } as unknown as MemoryOperation;
  await opened.store.importPortableState({
    records: [],
    blocks: [],
    links: [],
    operations: [forged],
  });
  const log = JSON.stringify(await opened.log());
  if (org !== "")
    expect(log, "fixture: the stored log holds the nested orgId").toContain(`"orgId":"${org}"`);
  expect(
    JSON.stringify(await opened.store.list(undefined, { allTenants: true })),
    "fixture: no live record names an organization",
  ).not.toContain("org-z");
}

async function expectFailClosed(
  opened: Opened,
  quoterId: string,
  run: () => Promise<MemoryDeletionReceipt | undefined>,
  what: string,
) {
  const before = entriesOf(await opened.log(), quoterId);
  expect(before, "fixture: X's entry holds the erased text").toContain(CONTENT);
  const receipt = await run();
  expect
    .soft(
      entriesOf(await opened.log(), quoterId) === before,
      `F5 ${what}: the erase WROTE an org-less entry while an orgId sits in a logged bundle`,
    )
    .toBe(true);
  if (receipt !== undefined)
    expect
      .soft(receipt, `F5 ${what}: X's unscrubbed entry was not counted (verified must be false)`)
      .toMatchObject({ found: true, verified: false });
}

async function expectScrubbed(
  opened: Opened,
  quoterId: string,
  run: () => Promise<MemoryDeletionReceipt | undefined>,
  what: string,
) {
  expect(
    entriesOf(await opened.log(), quoterId),
    "fixture: X's entry holds the erased text",
  ).toContain(CONTENT);
  const receipt = await run();
  expect
    .soft(
      entriesOf(await opened.log(), quoterId).includes(CONTENT),
      `control ${what}: the single-org exception did not scrub X's entry (REL parity)`,
    )
    .toBe(false);
  if (receipt !== undefined)
    expect
      .soft(receipt, `control ${what}: the receipt does not verify`)
      .toMatchObject({ found: true, verified: true });
}

describe.each(kinds)(
  "%s store, configured single-org: RED (c') an orgId only inside a logged bundle turns the exception off (v3.8c F5)",
  (kind) => {
    for (const entry of entries) {
      for (const [where, shape] of hiding) {
        it(`(c') ${where}, ${entry}: X's entry is not written and is counted`, async () => {
          const opened = await open(kind);
          await plant(opened, shape, "org-z");
          const { ana, quoter } = await seedPair(opened.store);
          await expectFailClosed(
            opened,
            quoter.id,
            () => erase(entry, opened.store, ana.id),
            where,
          );
        });
      }

      it(`(c') natural flow: an administrator restores another org's sealed bundle, deletes its record, ${entry}: X's entry is not written and is counted`, async () => {
        const opened = await open(kind);
        const donor = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
        const z = await donor.put(
          {
            orgId: "org-z",
            ownerId: "owner-z",
            scope: "user",
            content: "An unrelated org-z note",
            tags: [],
            importance: 0.5,
          },
          { ...admin },
        );
        await opened.store.restoreSnapshot(
          await donor.exportSnapshot({ ...admin, includeOperations: false }),
          { ...admin },
        );
        expect(
          await opened.store.delete(z.id, { ...admin }),
          "fixture: the restored org-z record is deleted",
        ).toBe(true);
        expect(
          JSON.stringify(await opened.store.list(undefined, { allTenants: true })),
          "fixture: no live record names an organization",
        ).not.toContain("org-z");
        expect(
          JSON.stringify(await opened.log()),
          "fixture: the logged restore bundle holds the org",
        ).toContain('"orgId":"org-z"');
        const { ana, quoter } = await seedPair(opened.store);
        await expectFailClosed(
          opened,
          quoter.id,
          () => erase(entry, opened.store, ana.id),
          "natural restore",
        );
      });

      it(`control: no org anywhere, ${entry}: X's entry is scrubbed and the receipt verifies`, async () => {
        const opened = await open(kind);
        const { ana, quoter } = await seedPair(opened.store);
        await expectScrubbed(opened, quoter.id, () => erase(entry, opened.store, ana.id), "no org");
      });

      it(`control: a nested orgId "" is missing (FISEC-F4), ${entry}: X's entry is scrubbed and the receipt verifies`, async () => {
        const opened = await open(kind);
        await plant(opened, hiding[0]![1], "");
        const { ana, quoter } = await seedPair(opened.store);
        await expectScrubbed(
          opened,
          quoter.id,
          () => erase(entry, opened.store, ana.id),
          'nested orgId ""',
        );
      });

      it(`control: an org in a live record, ${entry}: fails closed`, async () => {
        const opened = await open(kind);
        await opened.store.put(
          {
            orgId: "org-z",
            ownerId: "owner-z",
            scope: "user",
            content: "An unrelated org-z note",
            tags: [],
            importance: 0.5,
          },
          { ...admin },
        );
        const { ana, quoter } = await seedPair(opened.store);
        await expectFailClosed(
          opened,
          quoter.id,
          () => erase(entry, opened.store, ana.id),
          "live org",
        );
      });
    }
  },
);
