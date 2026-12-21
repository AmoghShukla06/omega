/**
 * P1-8 on the SQLite store (release hotfix on Core bbde58a8): a tag copy of the erased text or id in another record of the
 * erased record's own tenant and scope (a string tag, or an object or array tag element) keeps the erase unverified; the receipt
 * and the database hold no erased text, tag or provenance note in clear; another tenant's or scope's tag text does not change the
 * verdict. Through a tenant view, an administrator and a single-org store. Synthetic fixtures; canaries OME69HF_P18_*; no network.
 */
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore,
  memoryDeletionReceiptToJson,
  stampMemoryProvenance,
  summarizeMemoryDeletionReceipt,
  verifiablyDeleteMemory,
  type MemoryConnector,
  type MemoryRecord,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

const TEXT = "Ana keeps her passport in the blue drawer OME69HF_P18_TEXT";
const OWN_TAG = "OME69HF_P18_OWN_TAG_ana-private-label";
const NOTE = "OME69HF_P18_NOTE learned from Ana's message";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const A = { orgId: "org-a", ownerId: "owner-a" };
const B = { orgId: "org-b", ownerId: "owner-b" };
const A2 = { orgId: "org-a", ownerId: "owner-a2" };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

type Boundary = "tenant" | "administrator" | "single-org";
interface Fixture {
  readonly store: SqliteMemoryStore;
  readonly dir: string;
  readonly boundary: Boundary;
  readonly own: Record<string, string>;
  readonly erasing: MemoryStore;
  readonly writer: MemoryStore;
}

async function open(boundary: Boundary): Promise<Fixture> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69hf-p18-sqlite-"));
  dirs.push(dir);
  const options = boundary === "single-org" ? {} : { tenancy: "multi-tenant" as const };
  const store = await SqliteMemoryStore.open(path.join(dir, "memory.db"), options);
  const view = boundary === "single-org" ? store : createTenantScopedMemoryStore(store, A, options);
  const erasing = boundary === "administrator" ? administrator(store) : view;
  return {
    store,
    dir,
    boundary,
    own: boundary === "single-org" ? { ownerId: A.ownerId } : { ...A },
    erasing,
    writer: view,
  };
}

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
      const value = Reflect.get(inner, key);
      return typeof value === "function" ? value.bind(inner) : value;
    },
  });
}

const all = (f: Fixture) => f.store.list(undefined, { allTenants: true } as never);
async function ownScopeTagCopyHeld(f: Fixture, erased: MemoryRecord): Promise<boolean> {
  return (await all(f)).some(
    (record) =>
      record.id !== erased.id &&
      record.scope === erased.scope &&
      record.orgId === erased.orgId &&
      record.ownerId === erased.ownerId &&
      (JSON.stringify(record.tags).includes(TEXT) ||
        JSON.stringify(record.tags).includes(erased.id)),
  );
}
const putAna = (f: Fixture, extra: Partial<MemoryRecord> = {}) =>
  f.writer.put({
    ...f.own,
    scope: "user",
    content: TEXT,
    tags: [OWN_TAG],
    importance: 0.5,
    ...extra,
  } as never);
const putOther = (f: Fixture, tags: unknown[]) =>
  f.writer.put({
    ...f.own,
    scope: "user",
    content: "Ana's other note",
    tags,
    importance: 0.5,
  } as never);

const PLANTS: Readonly<Record<string, (f: Fixture, ana: MemoryRecord) => Promise<unknown>>> = {
  "put, string tag quoting the text": (f) => putOther(f, [`copy of ${TEXT}`]),
  "put, string tag naming the id": (f, ana) => putOther(f, [`see ${ana.id}`]),
  "put, object tag holding the text": (f) => putOther(f, [{ quote: TEXT }]),
  "put, array tag holding the text": (f) => putOther(f, [[TEXT]]),
  "restoreSnapshot, object tag holding the id": async (f, ana) => {
    const template = await putOther(f, ["plain"]);
    const bundle = await f.store.exportSnapshot();
    return f.store.restoreSnapshot(
      {
        ...bundle,
        records: [
          ...bundle.records,
          { ...template, id: "mem_ome69hf_p18_restore", tags: [{ ref: ana.id }] },
        ],
      } as typeof bundle,
      {
        allowFingerprintMismatch: true,
        ...(f.boundary === "single-org" ? {} : { orgId: A.orgId }),
      } as never,
    );
  },
};

for (const boundary of ["tenant", "administrator", "single-org"] as const) {
  describe(`P1-8: SQLite store, ${boundary} erase`, () => {
    for (const [what, plant] of Object.entries(PLANTS)) {
      it(`no verified receipt while a tag copy is live: ${what}`, async () => {
        const f = await open(boundary);
        try {
          const ana = await putAna(f);
          const planted = await plant(f, ana).then(
            () => undefined,
            (error: unknown) => error,
          );
          if (planted !== undefined) {
            expect(
              planted,
              `[sqlite / ${boundary} / ${what}] a refusal is a typed error`,
            ).toBeInstanceOf(TypeError);
            expect(String((planted as Error).message)).not.toContain(TEXT);
            expect(
              await ownScopeTagCopyHeld(f, ana),
              `[sqlite / ${boundary} / ${what}] a refused write keeps no tag copy`,
            ).toBe(false);
          }
          const receipt = await verifiablyDeleteMemory(f.erasing, ana.id, FAST);
          expect(receipt.deleted).toBe(true);
          const held = await ownScopeTagCopyHeld(f, ana);
          expect(
            receipt.verified && held,
            `[sqlite / ${boundary} / ${what}] P1-8: verified:true while a tag of another record in the erased record's own tenant and scope holds the erased text or id`,
          ).toBe(false);
          expect(JSON.stringify(receipt)).not.toContain(TEXT);
        } finally {
          f.store.close();
        }
      });
    }

    it("the receipt and the database hold no erased text, tag or note in clear", async () => {
      const f = await open(boundary);
      let receipt;
      try {
        const ana = await putAna(f, {
          metadata: stampMemoryProvenance({ metadata: {} }, {
            source: "learning",
            note: NOTE,
          } as never).metadata,
        } as never);
        receipt = await verifiablyDeleteMemory(f.erasing, ana.id, FAST);
        expect(receipt.verified, `[sqlite / ${boundary}] control: a clean erase is verified`).toBe(
          true,
        );
        const leaks: string[] = [];
        const serialized: Record<string, string> = {
          receipt: JSON.stringify(receipt),
          "memoryDeletionReceiptToJson (the --receipt-out file)": JSON.stringify(
            memoryDeletionReceiptToJson(receipt),
          ),
          summary: summarizeMemoryDeletionReceipt(receipt),
          "operation log": JSON.stringify(
            await f.store.listOperations({ allTenants: true } as never),
          ),
        };
        for (const [where, text] of Object.entries(serialized)) {
          for (const [name, secret] of [
            ["erased text", TEXT],
            ["erased record's tag", OWN_TAG],
            ["erased record's provenance note", NOTE],
          ] as const)
            if (text.includes(secret)) leaks.push(`${where} holds the ${name}`);
        }
        expect(leaks, `[sqlite / ${boundary}] P1-8(c): erased content in clear`).toEqual([]);
      } finally {
        f.store.close();
      }
      for (const name of await readdir(f.dir)) {
        const bytes = await readFile(path.join(f.dir, name));
        for (const secret of [TEXT, OWN_TAG, NOTE])
          expect(
            bytes.includes(Buffer.from(secret)),
            `[sqlite / ${boundary}] database file ${name} holds a canary`,
          ).toBe(false);
      }
    });

    for (const other of [
      "another tenant (org-b)",
      "another scope of the same organization",
    ] as const) {
      if (boundary === "single-org" && other === "another tenant (org-b)") continue;
      it(`the verdict does not depend on ${other}'s tag text, and its record is not written`, async () => {
        const verdicts: boolean[] = [];
        for (const tags of [
          [`copy of ${TEXT}`, "REF"],
          ["unrelated", "words"],
        ]) {
          const f = await open(boundary);
          try {
            const ana = await putAna(f);
            const identity =
              other === "another tenant (org-b)"
                ? B
                : boundary === "single-org"
                  ? { ownerId: A2.ownerId }
                  : A2;
            const writer =
              boundary === "single-org"
                ? f.store
                : createTenantScopedMemoryStore(
                    f.store,
                    other === "another tenant (org-b)" ? B : A2,
                    { tenancy: "multi-tenant" },
                  );
            const theirs = await writer.put({
              ...identity,
              scope: "user",
              content: "Their own note",
              tags: tags.map((tag) => (tag === "REF" ? `ref ${ana.id}` : tag)),
              importance: 0.5,
            } as never);
            const before = JSON.stringify((await all(f)).find((record) => record.id === theirs.id));
            const receipt = await verifiablyDeleteMemory(f.erasing, ana.id, FAST);
            verdicts.push(receipt.verified);
            expect(
              JSON.stringify((await all(f)).find((record) => record.id === theirs.id)),
              `[sqlite / ${boundary} / ${other}] rule b: their record is not written`,
            ).toBe(before);
          } finally {
            f.store.close();
          }
        }
        expect(
          verdicts,
          `[sqlite / ${boundary}] ${other}: the verdict is the same whatever their tag text is`,
        ).toEqual([true, true]);
      });
    }

    it("control: string tags still work and a clean erase is verified", async () => {
      const f = await open(boundary);
      try {
        const ana = await putAna(f);
        const tagged = await putOther(f, ["profile", "pii"]);
        const receipt = await verifiablyDeleteMemory(f.erasing, ana.id, FAST);
        expect(receipt).toMatchObject({
          found: true,
          deleted: true,
          verified: true,
          auditContentResidual: false,
        });
        expect((await all(f)).find((record) => record.id === tagged.id)?.tags).toEqual([
          "profile",
          "pii",
        ]);
      } finally {
        f.store.close();
      }
    });
  });
}
