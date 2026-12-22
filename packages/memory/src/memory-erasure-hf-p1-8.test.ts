/**
 * P1-8 (release hotfix on Core bbde58a8): tag copies of an erased record, and the receipt's own copy of its tags.
 *
 * (a) A tag element that is not a string (an object or an array holding the erased text or id) went in through put, update,
 *     importPortableState and restoreSnapshot, and the erase check skipped it: the receipt said verified: true over live text.
 * (b) A plain string tag of another record in the erased record's own tenant and scope that quotes the erased text, or names
 *     the erased id, is the same finding: a verified receipt over such a tag is a false proof of erasure.
 * (c) The receipt itself held the erased record's tags in clear (and the provenance note), and the receipt is what an auditor
 *     archives (`omega memory delete --receipt-out`).
 * Controls: another tenant's or another scope's tag text does not change the verdict and is not written (fi-security rule b);
 * string tags still work; the erased record's own log entries are still redacted.
 * Every store kind: in-memory, file (keyed), file (`encryption: false`); through a tenant view, an administrator and a
 * single-org store. Synthetic fixtures; canaries OME69HF_P18_*; no network.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  memoryDeletionReceiptToJson,
  summarizeMemoryDeletionReceipt,
  verifiablyDeleteMemory,
} from "./memory-deletion.js";
import { stampMemoryProvenance } from "./memory-provenance.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { MemoryFileCipher } from "./stores/memory-file-encryption.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  memorySnapshotBundleFingerprint,
  type MemoryConnector,
  type MemoryStore,
} from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

const TEXT = "Ana keeps her passport in the blue drawer OME69HF_P18_TEXT";
const OWN_TAG = "OME69HF_P18_OWN_TAG_ana-private-label";
const NOTE = "OME69HF_P18_NOTE learned from Ana's message";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const A = { orgId: "org-a", ownerId: "owner-a" };
const B = { orgId: "org-b", ownerId: "owner-b" };
const A2 = { orgId: "org-a", ownerId: "owner-a2" }; // the same organization, another owner: another scope

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

type Kind = "memory" | "file-keyed" | "file-plain";
type Boundary = "tenant" | "administrator" | "single-org";
const KINDS: readonly Kind[] = ["memory", "file-keyed", "file-plain"];
const BOUNDARIES: readonly Boundary[] = ["tenant", "administrator", "single-org"];

interface Fixture {
  readonly store: MemoryConnector;
  readonly file?: string;
  readonly kind: Kind;
  readonly boundary: Boundary;
  readonly own: Record<string, string>;
  readonly erasing: MemoryStore;
  readonly writer: MemoryStore;
}

async function open(kind: Kind, boundary: Boundary): Promise<Fixture> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69hf-p18-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const options = boundary === "single-org" ? {} : { tenancy: "multi-tenant" as const };
  const store = (
    kind === "memory"
      ? new InMemoryMemoryStore(options)
      : new FileMemoryStore(
          file,
          kind === "file-plain" ? { ...options, encryption: false } : options,
        )
  ) as MemoryConnector;
  const own: Record<string, string> = boundary === "single-org" ? { ownerId: A.ownerId } : { ...A };
  const view = boundary === "single-org" ? store : createTenantScopedMemoryStore(store, A, options);
  const erasing = boundary === "administrator" ? administrator(store) : view;
  return {
    store,
    ...(kind === "memory" ? {} : { file }),
    kind,
    boundary,
    own,
    erasing,
    writer: view,
  };
}

/** The platform administrator: lists and deletes across tenants. */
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
const ops = (f: Fixture) =>
  (f.store as unknown as { listOperations(o?: unknown): Promise<unknown[]> }).listOperations({
    allTenants: true,
  });

/** Whether a live record other than `erased`, in its tenant and scope, holds the erased text or id anywhere in its tags (test oracle only). */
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

type Plant = (f: Fixture, ana: MemoryRecord) => Promise<unknown>;
/** The ways a record of Ana's own tenant and scope comes to hold a tag copy of the erased text or id. */
const PLANTS: Readonly<Record<string, Plant>> = {
  "put, string tag quoting the text": (f) => putOther(f, [`copy of ${TEXT}`]),
  "put, string tag naming the id": (f, ana) => putOther(f, [`see ${ana.id}`]),
  "put, object tag holding the text": (f) => putOther(f, [{ quote: TEXT }]),
  "put, array tag holding the text": (f) => putOther(f, [[TEXT]]),
  "put, object tag holding the id": (f, ana) => putOther(f, [{ ref: ana.id }]),
  "put, object key holding the text": (f) => putOther(f, [{ [TEXT]: 1 }]),
  "update, array tag holding the text": async (f) => {
    const other = await putOther(f, ["plain"]);
    return (
      f.store as unknown as { update(id: string, p: unknown, o: unknown): Promise<unknown> }
    ).update(
      other.id,
      { tags: [["x", { deep: [TEXT] }]] },
      f.boundary === "single-org" ? undefined : { identity: A },
    );
  },
  "importPortableState, object tag holding the text": async (f) => {
    const template = await putOther(f, ["plain"]);
    return (
      f.store as unknown as { importPortableState(s: unknown): Promise<void> }
    ).importPortableState({
      records: [{ ...template, id: "mem_ome69hf_p18_import", tags: [{ quote: TEXT }] }],
      blocks: [],
      links: [],
      operations: [],
    });
  },
  "importPortableState, string tag quoting the text": async (f) => {
    const template = await putOther(f, ["plain"]);
    return (
      f.store as unknown as { importPortableState(s: unknown): Promise<void> }
    ).importPortableState({
      records: [{ ...template, id: "mem_ome69hf_p18_import_s", tags: [TEXT] }],
      blocks: [],
      links: [],
      operations: [],
    });
  },
  "restoreSnapshot, array tag holding the text": async (f) => {
    const template = await putOther(f, ["plain"]);
    const bundle = await f.store.exportSnapshot();
    const edited = {
      ...bundle,
      records: [...bundle.records, { ...template, id: "mem_ome69hf_p18_restore", tags: [[TEXT]] }],
    } as typeof bundle;
    return f.store.restoreSnapshot({
      ...edited,
      fingerprint: memorySnapshotBundleFingerprint(edited),
    });
  },
};

const label = (f: Fixture, what: string) => `[${f.kind} / ${f.boundary} / ${what}]`;

for (const kind of KINDS) {
  for (const boundary of BOUNDARIES) {
    describe(`P1-8: ${kind} store, ${boundary} erase`, () => {
      for (const [what, plant] of Object.entries(PLANTS)) {
        it(`no verified receipt while a tag copy is live: ${what}`, async () => {
          const f = await open(kind, boundary);
          const ana = await putAna(f);
          const planted = await plant(f, ana).then(
            () => undefined,
            (error: unknown) => error,
          );
          if (planted !== undefined) {
            // a refused write: typed, value-free, and nothing kept
            expect(planted, `${label(f, what)} a refusal is a typed error`).toBeInstanceOf(
              TypeError,
            );
            expect(
              String((planted as Error).message),
              `${label(f, what)} the refusal names no erased text`,
            ).not.toContain(TEXT);
            expect(
              await ownScopeTagCopyHeld(f, ana),
              `${label(f, what)} a refused write keeps no tag copy`,
            ).toBe(false);
          }
          const receipt = await verifiablyDeleteMemory(f.erasing, ana.id, FAST);
          expect(receipt.deleted, `${label(f, what)} the record itself is erased`).toBe(true);
          const held = await ownScopeTagCopyHeld(f, ana);
          expect(
            receipt.verified && held,
            `${label(f, what)} P1-8: verified:true while a tag of another record in the erased record's own tenant and scope holds the erased text or id`,
          ).toBe(false);
          if (held)
            expect(
              receipt.auditVerificationReason,
              `${label(f, what)} the unverified receipt says why, value-free`,
            ).toEqual(expect.any(String));
          expect(
            JSON.stringify(receipt),
            `${label(f, what)} the receipt holds no erased text`,
          ).not.toContain(TEXT);
        });
      }

      it("the receipt and every durable record the erase leaves hold no erased text, tag or note in clear", async () => {
        const f = await open(kind, boundary);
        const ana = await putAna(f, {
          metadata: stampMemoryProvenance({ metadata: {} }, {
            source: "learning",
            note: NOTE,
          } as never).metadata,
        } as never);
        const receipt = await verifiablyDeleteMemory(f.erasing, ana.id, FAST);
        expect(receipt.verified, `${label(f, "receipt")} control: a clean erase is verified`).toBe(
          true,
        );
        const plainHashes = [TEXT, OWN_TAG, JSON.stringify(TEXT)].map((text) =>
          createHash("sha256").update(text).digest("hex"),
        );
        const serialized: Record<string, string> = {
          receipt: JSON.stringify(receipt),
          "memoryDeletionReceiptToJson (the --receipt-out file)": JSON.stringify(
            memoryDeletionReceiptToJson(receipt),
          ),
          summary: summarizeMemoryDeletionReceipt(receipt),
          "operation log": JSON.stringify(await ops(f)),
        };
        if (f.file !== undefined) {
          const raw = await readFile(f.file, "utf8");
          serialized["store file (opened)"] =
            kind === "file-keyed" ? await new MemoryFileCipher(f.file).open(raw) : raw;
        }
        const leaks: string[] = [];
        for (const [where, text] of Object.entries(serialized)) {
          for (const [name, secret] of [
            ["erased text", TEXT],
            ["erased record's tag", OWN_TAG],
            ["erased record's provenance note", NOTE],
            ...plainHashes.map((hash) => ["unkeyed sha256 of erased content", hash]),
          ] as const) {
            if (text.includes(secret)) leaks.push(`${where} holds the ${name}`);
          }
        }
        expect(leaks, `${label(f, "receipt")} P1-8(c): erased content in clear`).toEqual([]);
      });

      for (const other of [
        "another tenant (org-b)",
        "another scope of the same organization",
      ] as const) {
        if (boundary === "single-org" && other === "another tenant (org-b)") continue;
        it(`the verdict does not depend on ${other}'s tag text, and its record is not written`, async () => {
          const verdicts: boolean[] = [];
          for (const tags of [
            [`copy of ${TEXT}`, "OME69HF_P18_REF"],
            ["unrelated", "words"],
          ]) {
            const f = await open(kind, boundary);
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
              tags: tags.map((tag) => tag.replace("OME69HF_P18_REF", `ref ${ana.id}`)),
              importance: 0.5,
            } as never);
            const before = JSON.stringify((await all(f)).find((record) => record.id === theirs.id));
            const receipt = await verifiablyDeleteMemory(f.erasing, ana.id, FAST);
            verdicts.push(receipt.verified);
            expect(
              JSON.stringify((await all(f)).find((record) => record.id === theirs.id)),
              `${label(f, other)} rule b: their record is not written`,
            ).toBe(before);
          }
          expect(
            verdicts,
            `${other}: the verdict is the same whatever their tag text is, and a clean erase is verified`,
          ).toEqual([true, true]);
        });
      }

      it("controls: string tags still work, and the erased record's own log entries are still redacted", async () => {
        const f = await open(kind, boundary);
        const ana = await putAna(f);
        const tagged = await putOther(f, ["profile", "pii"]);
        expect((await all(f)).find((record) => record.id === tagged.id)?.tags).toEqual([
          "profile",
          "pii",
        ]);
        const receipt = await verifiablyDeleteMemory(f.erasing, ana.id, FAST);
        expect(receipt, `${label(f, "control")} a clean erase is verified`).toMatchObject({
          found: true,
          deleted: true,
          verified: true,
          auditContentResidual: false,
        });
        expect(JSON.stringify(await ops(f))).not.toContain(TEXT);
        expect((await all(f)).find((record) => record.id === tagged.id)?.tags).toEqual([
          "profile",
          "pii",
        ]);
      });
    });
  }
}

describe("P1-8: a store file written before the refusal (a non-string tag already on disk)", () => {
  for (const boundary of BOUNDARIES) {
    it(`file (encryption: false), ${boundary} erase: an object tag already in the document keeps the erase unverified`, async () => {
      const f = await open("file-plain", boundary);
      const ana = await putAna(f);
      await putOther(f, ["OME69HF_P18_LEGACY_PLACEHOLDER"]);
      const raw = await readFile(f.file!, "utf8");
      expect(raw).toContain('"OME69HF_P18_LEGACY_PLACEHOLDER"');
      await writeFile(
        f.file!,
        raw.replace('"OME69HF_P18_LEGACY_PLACEHOLDER"', JSON.stringify({ quote: TEXT })),
      );
      const options =
        boundary === "single-org"
          ? { encryption: false }
          : { tenancy: "multi-tenant" as const, encryption: false };
      const reopened = new FileMemoryStore(f.file!, options) as MemoryConnector;
      const g: Fixture = {
        ...f,
        store: reopened,
        erasing:
          boundary === "administrator"
            ? administrator(reopened)
            : boundary === "tenant"
              ? createTenantScopedMemoryStore(reopened, A, { tenancy: "multi-tenant" })
              : reopened,
      };
      expect(await ownScopeTagCopyHeld(g, ana), "fixture: the legacy object tag loads").toBe(true);
      const receipt = await verifiablyDeleteMemory(g.erasing, ana.id, FAST);
      expect(
        receipt.verified,
        `${label(g, "legacy object tag")} P1-8: verified:true while a tag of another record in the erased record's own tenant and scope holds the erased text`,
      ).toBe(false);
      expect(JSON.stringify(receipt)).not.toContain(TEXT);
    });
  }
});
