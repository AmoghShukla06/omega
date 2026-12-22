import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  memoryDeletionReceiptToJson,
  verifiablyDeleteMemories,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
  type VerifiableDeleteOptions,
} from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";
import type { JsonObject } from "./types.js";

// the keyed-copy check of an erase counts only records the erasure could own, or records derived from the subject.
// Evidence class: deterministic fixtures through public entry points (FileMemoryStore with its default sealed file and data key, put,
// importPortableState, verifiablyDeleteMemory, verifiablyDeleteMemories). No model, no network. Synthetic text only.
//
// FI-SECURITY RULING (2026-11-30, binding), quoted:
// 1. SCOPE: erasureKeyedCopyHeld counts a keyed copy only in records the erasure could own: same owner; ownerless records in the same
//    workspace or session; and any record, whatever its owner, whose provenance links to one of the subject's records (a summary,
//    derived or consolidated record, or an op-log entry built from the subject's turn). Independent identical text in another owner's
//    record with no provenance link to the subject does not hold the receipt.
// 2. NO cross-owner line: nothing about other owners' records in the subject's receipt, the CLI output or --json (not even a count).
//    If useful, an admin-only audit count with no text and no owner may exist elsewhere; the eraser gets nothing.
// 3. REASONS: each unverified reason names its real cause; [not ever] the op-log reason for a keyed-copy hit.
// 4. TESTS (RED first, 3x at HEAD0 then GREEN 3x): (a) dana and lee with the identical sentence through the real chat runtime: dana's
//    erase verifies all (e.g. 27/27) and the output/receipts/--json contain nothing about lee or his record; (b) a lee-owned record
//    DERIVED from dana's turn (provenance link) still holds dana's receipt, with its own reason; (c) an ownerless shared record in the
//    same workspace with dana's text holds it; (d) the op-log reason appears only for a real op-log hit.
// (In item 3, "[not ever]" stands for one word of the ruling's text, under the repository's word rule for added lines.)
//
// Cell (a) through the real chat runtime is in packages/cli/src/memory-erase.test.ts; the cells here pin the store rule.

const DOG = "What's my dog's name? ZZ1254_COPY_SCOPE_SYNTH";
const FAST: VerifiableDeleteOptions = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const OPLOG_REASON =
  "Erasure is incomplete: an operation-log entry in the erased record's tenant and scope still names the erased id or holds its text.";
const KEYED_COPY_REASON =
  "Erasure is incomplete: another record of the erased record's owner, workspace or session still holds the erased text.";
const DERIVED_COPY_REASON =
  "Erasure is incomplete: a record derived from the erased record still holds the erased text.";
const at = "2026-11-30T00:00:00.000Z";
const ADMIN = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
/** A fixture value given to an entry point whose parameter type it does not spell out (multi-tenant options, a portable bundle). */
const loose = <T>(value: unknown): T => value as T;
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function sealedStore(): Promise<FileMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1254-copy-scope-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"));
}
interface Place {
  readonly ownerId?: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly scope?: "session" | "workspace" | "user";
}
async function write(
  store: FileMemoryStore,
  place: Place,
  content = DOG,
  metadata: JsonObject = {},
): Promise<string> {
  const { scope = "session", ...ids } = place;
  return (
    await store.put({
      scope,
      agentId: "omega-chat",
      ...ids,
      content,
      tags: ["conversation"],
      importance: 0.3,
      metadata,
    })
  ).id;
}
const DANA: Place = { ownerId: "dana", workspaceId: "acme", sessionId: "dana-2" };
const LEE: Place = { ownerId: "lee", workspaceId: "acme", sessionId: "lee-1" };
/** An administrator's handle on a multi-tenant store: it lists and deletes across tenants. */
function administrator(store: MemoryStore): MemoryStore {
  return new Proxy(store, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true });
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, { ...opts, ...ADMIN });
      const value = Reflect.get(inner, key),
        own = Reflect.getOwnPropertyDescriptor(inner, key);
      return typeof value === "function" && own?.configurable !== false ? value.bind(inner) : value;
    },
  });
}
/** The receipt as a caller sees it: the JSON projection, as `delete --json` and the receipt files carry it. */
const seen = (receipt: MemoryDeletionReceipt): string =>
  JSON.stringify(memoryDeletionReceiptToJson(receipt));

describe("keyed-copy scope (fi-security ruling 2026-11-30): records the erasure could own, or derived from the subject", () => {
  it("(a) RED: lee's own identical sentence, no provenance link, does not hold dana's receipt; the receipt holds nothing of lee", {
    timeout: 60_000,
  }, async () => {
    const store = await sealedStore();
    const dana = await write(store, DANA),
      lee = await write(store, LEE);
    const receipt = await verifiablyDeleteMemory(store, dana, FAST);
    expect(receipt).toMatchObject({
      found: true,
      deleted: true,
      verified: true,
      auditContentResidual: false,
      physicalResidual: false,
    });
    expect(receipt.auditVerificationReason, "no reason on a verified receipt").toBeUndefined();
    expect(seen(receipt), "lee's record id is not in dana's receipt").not.toContain(lee);
    expect(seen(receipt), "lee is not named in dana's receipt").not.toContain("lee");
    expect(
      (await store.list()).map((record) => record.id),
      "lee's record is left as it was",
    ).toEqual([lee]);
  });

  it("(a) RED: another organization's identical text, no provenance link, does not hold the receipt either", {
    timeout: 60_000,
  }, async () => {
    const store = await sealedStore();
    const dana = await write(store, DANA);
    await store.importPortableState(
      loose({
        records: [
          {
            id: "mem_ome1254_other_org",
            orgId: "org-b",
            scope: "session",
            ownerId: "lee",
            workspaceId: "acme",
            agentId: "omega-chat",
            sessionId: "lee-1",
            content: DOG,
            tags: [],
            importance: 0.5,
            metadata: {},
            createdAt: at,
            updatedAt: at,
          },
        ],
        blocks: [],
        links: [],
        operations: [],
      }),
      loose(ADMIN),
    );
    const receipt = await verifiablyDeleteMemory(store, dana, FAST);
    expect(receipt.verified).toBe(true);
    expect(seen(receipt)).not.toContain("mem_ome1254_other_org");
  });

  it("(a) RED: a set erase of dana's records with lee's identical sentence live reads verified:true for every receipt", {
    timeout: 60_000,
  }, async () => {
    const store = await sealedStore();
    const first = await write(store, DANA),
      second = await write(store, { ...DANA, sessionId: "dana-3" }),
      lee = await write(store, LEE);
    const receipts = await verifiablyDeleteMemories(store, [first, second], FAST);
    expect(receipts.map((receipt) => receipt.verified)).toEqual([true, true]);
    for (const receipt of receipts) expect(seen(receipt)).not.toContain(lee);
  });

  it("(a) RED: lee's identical remembered fact in the shared workspace does not hold dana's receipt through his own write's log entry", {
    timeout: 60_000,
  }, async () => {
    const store = await sealedStore();
    const fact = "My dog is Biscuit ZZ1254_COPY_SCOPE_SYNTH";
    const dana = await write(
        store,
        { ownerId: "dana", workspaceId: "acme", scope: "workspace" },
        fact,
      ),
      lee = await write(store, { ownerId: "lee", workspaceId: "acme", scope: "workspace" }, fact);
    const receipt = await verifiablyDeleteMemory(store, dana, FAST);
    expect(receipt).toMatchObject({ verified: true, auditContentResidual: false });
    expect(seen(receipt)).not.toContain(lee);
    // An ownerless record of the same workspace with the same text, written the same way, holds it (ruling item 1).
    const shared = await sealedStore();
    const danaToo = await write(
      shared,
      { ownerId: "dana", workspaceId: "acme", scope: "workspace" },
      fact,
    );
    await write(shared, { workspaceId: "acme", scope: "workspace" }, fact);
    expect(await verifiablyDeleteMemory(shared, danaToo, FAST)).toMatchObject({
      verified: false,
      auditVerificationReason: KEYED_COPY_REASON,
    });
  });

  it("(b) RED: a lee-owned summary consolidated from dana's turn holds dana's receipt, with the derived-copy reason", {
    timeout: 60_000,
  }, async () => {
    const store = await sealedStore();
    const dana = await write(store, DANA);
    const summary = await write(store, { ...LEE, scope: "workspace" }, DOG, {
      consolidatedFrom: [dana],
    });
    const receipt = await verifiablyDeleteMemory(store, dana, FAST);
    expect(receipt).toMatchObject({
      found: true,
      deleted: true,
      verified: false,
      physicalResidual: false,
      auditVerificationReason: DERIVED_COPY_REASON,
    });
    expect(seen(receipt), "the holder is not named in the receipt").not.toContain(summary);
    expect(seen(receipt)).not.toContain("lee");
  });

  it("(b) RED: a lee-owned conversation fact whose sources name dana's turn holds dana's receipt, with the derived-copy reason", {
    timeout: 60_000,
  }, async () => {
    const store = await sealedStore();
    const dana = await write(store, DANA);
    await write(store, LEE, DOG, {
      fact: { subject: "dana", predicate: "asked", object: DOG, sourceRecordIds: [dana] },
    });
    const receipt = await verifiablyDeleteMemory(store, dana, FAST);
    expect(receipt.verified).toBe(false);
    expect(receipt.auditVerificationReason).toBe(DERIVED_COPY_REASON);
  });

  it("(c) RED: an ownerless record in dana's workspace with dana's text holds the receipt, with the keyed-copy reason", {
    timeout: 60_000,
  }, async () => {
    const store = await sealedStore();
    const dana = await write(store, DANA);
    await write(store, { workspaceId: "acme", scope: "workspace" });
    const receipt = await verifiablyDeleteMemory(store, dana, FAST);
    expect(receipt).toMatchObject({
      found: true,
      deleted: true,
      verified: false,
      auditVerificationReason: KEYED_COPY_REASON,
    });
  });

  it("(c) RED: an ownerless record in dana's session holds the receipt; an ownerless record of another workspace and session does not", {
    timeout: 60_000,
  }, async () => {
    const inSession = await sealedStore();
    const dana = await write(inSession, DANA);
    await write(inSession, { sessionId: "dana-2" });
    expect((await verifiablyDeleteMemory(inSession, dana, FAST)).auditVerificationReason).toBe(
      KEYED_COPY_REASON,
    );
    const elsewhere = await sealedStore();
    const danaToo = await write(elsewhere, DANA);
    await write(elsewhere, { workspaceId: "globex", sessionId: "globex-1" });
    expect(
      (await verifiablyDeleteMemory(elsewhere, danaToo, FAST)).verified,
      "an ownerless record outside dana's workspace and session",
    ).toBe(true);
  });

  it("(c) RED: dana's own identical record outside the request holds the receipt, with the keyed-copy reason (not the op-log reason)", {
    timeout: 60_000,
  }, async () => {
    const store = await sealedStore();
    const dana = await write(store, DANA);
    await write(store, { ...DANA, sessionId: "dana-1" });
    const receipt = await verifiablyDeleteMemory(store, dana, FAST);
    expect(receipt).toMatchObject({ verified: false, auditVerificationReason: KEYED_COPY_REASON });
  });

  it("(d) RED: the op-log reason only for a real op-log hit: a copy of the erased id landed in a snapshot entry after the erase", {
    timeout: 60_000,
  }, async () => {
    // A real op-log hit: an administrator imports, after the erase, a snapshot entry holding a copy under the erased id (v3.8 steer (2)(i)).
    const store = new InMemoryMemoryStore(loose({ tenancy: "multi-tenant" }));
    const place = { orgId: "org-a", scope: "session" as const, agentId: "omega-chat", ...DANA };
    const dana = (await store.put(loose({ ...place, content: DOG, tags: [], importance: 0.5 }))).id;
    expect(
      (await verifiablyDeleteMemory(administrator(store), dana, FAST)).verified,
      "fixture: dana's erase is complete",
    ).toBe(true);
    await store.importPortableState(
      loose({
        records: [],
        blocks: [],
        links: [],
        operations: [
          {
            id: "memop_ome1254_copy",
            kind: "snapshot.create",
            createdAt: at,
            after: {
              records: [
                {
                  id: dana,
                  ...place,
                  orgId: "org-b",
                  content: DOG,
                  tags: [],
                  importance: 0.5,
                  metadata: {},
                  createdAt: at,
                  updatedAt: at,
                },
              ],
            },
          },
        ],
      }),
      loose(ADMIN),
    );
    const again = await verifiablyDeleteMemory(administrator(store), dana, FAST);
    expect(again.verified).toBe(false);
    expect(again.auditVerificationReason, "a real op-log hit carries the op-log reason").toBe(
      OPLOG_REASON,
    );
    // A keyed-copy hit with no op-log entry does not carry the op-log reason (cells (b) and (c) above give their own).
    const copyOnly = await sealedStore();
    const id = await write(copyOnly, DANA);
    await write(copyOnly, { ...DANA, sessionId: "dana-1" });
    expect((await verifiablyDeleteMemory(copyOnly, id, FAST)).auditVerificationReason).not.toBe(
      OPLOG_REASON,
    );
  });
});
