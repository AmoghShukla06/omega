import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.8 writer H2: adversarial cells on the R-1, R-5 and R-6 rules (fi-security c88774ea; Q2 2ae5774b). Evidence class: deterministic fixtures
// through public entry points. No model, no network. Synthetic canaries only.
// - R-6: a park, the tombstone's own restore, then an erase: the record's own entries are written (REL parity); a park after the holder's own update.
// - R-5: a same-organization other-owner swap; a swap followed by an honest export/restore round trip; a swap through a fresh file handle.
// - R-1: a restore whose bundle embeds an entry claiming the erased record's own entry id while holding another text (an administrator's restore):
//   only an embedded entry byte-equal to the store's own entry (as held before this erase redacted it) is proven by the own-entry rule.

const BTEXT = "Bo ZZV38H2_ADV_SYNTH_CANARY note";
const ATEXT = "Ana ZZV38H2_ADV_SYNTH_ORGA note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const PLACE = {
  scope: "session" as const,
  ownerId: "owner-u",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-p",
};
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file-keyed" | "file-plain";
type Store = InMemoryMemoryStore | FileMemoryStore;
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
async function open(kind: Kind): Promise<() => Store> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" } as never);
    return () => store;
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38h2-adv-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return () =>
    new FileMemoryStore(file, {
      tenancy: "multi-tenant",
      ...(kind === "file-plain" ? { encryption: false } : {}),
    } as never);
}
const anaOf = (id: string, place: Record<string, unknown> = {}) => {
  const now = new Date().toISOString();
  return {
    id,
    orgId: "org-a",
    ...PLACE,
    content: ATEXT,
    tags: [],
    importance: 0.5,
    metadata: {},
    createdAt: now,
    updatedAt: now,
    ...place,
  };
};
const copiesOf = async (handle: () => Store, text: string) =>
  new Map(
    (await handle().listOperations({ allTenants: true } as never))
      .filter((op) => JSON.stringify(op).includes(text))
      .map((op) => [op.id, JSON.stringify(op)]),
  );
const viewOf = (store: Store) =>
  createTenantScopedMemoryStore(
    store as MemoryStore,
    { ...PLACE, orgId: "org-a" } as never,
    { tenancy: "multi-tenant" } as never,
  );

describe("H2 adversarial (v3.8): R-6 controls and R-5/R-1 attacks", () => {
  for (const kind of ["inmemory", "file-keyed", "file-plain"] as const) {
    it(`adv r6 control [${kind}]: Ana put, park, the tombstone's restore, erase: verified:true, none of Ana's text left`, async () => {
      const handle = await open(kind);
      const ana = await handle().put({
        orgId: "org-a",
        ...PLACE,
        content: ATEXT,
        tags: [],
        importance: 0.5,
      } as never);
      await handle().tombstone(ana.id, { reason: "evict", ...admin } as never);
      await (
        handle() as unknown as { restore(id: string, options: unknown): Promise<unknown> }
      ).restore(ana.id, { ...admin });
      expect(
        (await verifiablyDeleteMemory(administrator(handle() as MemoryStore), ana.id, FAST))
          .verified,
      ).toBe(true);
      await handle().put({
        orgId: "org-a",
        ...PLACE,
        sessionId: "session-z",
        content: "unrelated",
        tags: [],
        importance: 0.5,
      } as never);
      expect(
        JSON.stringify(await handle().listOperations({ allTenants: true } as never)),
      ).not.toContain(ATEXT);
    });
    it(`adv r6 [${kind}]: Bo org-b put+delete, import Ana, Ana's own update, park then erase via the view: Bo's entries byte-identical, Ana's own update written`, async () => {
      const handle = await open(kind);
      const bo = await handle().put({
        orgId: "org-b",
        ...PLACE,
        content: BTEXT,
        tags: [],
        importance: 0.5,
      } as never);
      expect(await handle().delete(bo.id, { ...admin } as never)).toBe(true);
      await handle().importPortableState(
        { records: [anaOf(bo.id)], blocks: [], links: [], operations: [] } as never,
        { ...admin } as never,
      );
      await handle().update(bo.id, { content: `${ATEXT} updated` }, { ...admin } as never);
      const pre = await copiesOf(handle, BTEXT);
      await handle().tombstone(bo.id, { reason: "evict", ...admin } as never);
      const receipt = await verifiablyDeleteMemory(viewOf(handle()), bo.id, FAST);
      await handle().put({
        orgId: "org-a",
        ...PLACE,
        sessionId: "session-z",
        content: "unrelated",
        tags: [],
        importance: 0.5,
      } as never);
      const post = await copiesOf(handle, BTEXT);
      expect
        .soft(
          [...pre].filter(([id, bytes]) => post.get(id) !== bytes).length,
          "Bo's entries were written",
        )
        .toBe(0);
      expect.soft(receipt.verified, "verified:true while Bo's entries hold Bo's text").toBe(false);
      expect
        .soft(
          (await handle().listOperations({ allTenants: true } as never)).filter(
            (op) =>
              op.memoryId === bo.id &&
              op.kind === "record.update" &&
              JSON.stringify(op).includes(`${ATEXT} updated`),
          ).length,
          "Ana's own update was left",
        )
        .toBe(0);
    });
    for (const shape of [
      "same-org other owner",
      "swap then round trip",
      "swap then fresh-handle erase",
    ] as const) {
      it(`adv r5 [${kind}] [${shape}]: Bo's entries byte-identical, no verified:true over them`, async () => {
        const handle = await open(kind);
        const boPlace =
          shape === "same-org other owner"
            ? { orgId: "org-a", ownerId: "owner-zz-b" }
            : { orgId: "org-b" };
        const bo = await handle().put({
          ...PLACE,
          ...boPlace,
          content: BTEXT,
          tags: [],
          importance: 0.5,
        } as never);
        const bundle = (await handle().exportSnapshot({ ...admin } as never)) as unknown as {
          records: unknown[];
        };
        await handle().restoreSnapshot(
          { ...bundle, records: [anaOf(bo.id)] } as never,
          { ...admin, allowFingerprintMismatch: true, allowOrgRehome: true } as never,
        );
        if (shape === "swap then round trip")
          await handle().restoreSnapshot(
            (await handle().exportSnapshot({ ...admin } as never)) as never,
            { ...admin } as never,
          );
        const pre = await copiesOf(handle, BTEXT);
        expect(pre.size, "fixture: Bo's text is held").toBeGreaterThan(0);
        const receipt = await verifiablyDeleteMemory(
          shape === "swap then fresh-handle erase"
            ? viewOf(handle())
            : administrator(handle() as MemoryStore),
          bo.id,
          FAST,
        );
        await handle().put({
          orgId: "org-a",
          ...PLACE,
          sessionId: "session-z",
          content: "unrelated",
          tags: [],
          importance: 0.5,
        } as never);
        const post = await copiesOf(handle, BTEXT);
        expect
          .soft(
            [...pre].filter(([id, bytes]) => post.get(id) !== bytes).length,
            "Bo's entries were written",
          )
          .toBe(0);
        expect
          .soft(receipt.verified && post.size > 0, "verified:true while Bo's text is held")
          .toBe(false);
      });
    }
    it(`adv r1 RED [${kind}]: an administrator's restore embeds an entry claiming Ana's own put id with another text (no organization): left byte-identical, verified:false`, async () => {
      const handle = await open(kind);
      const ana = await handle().put({
        orgId: "org-a",
        ...PLACE,
        content: ATEXT,
        tags: [],
        importance: 0.5,
      } as never);
      const bundle = (await handle().exportSnapshot({ ...admin } as never)) as unknown as {
        operations: Array<Record<string, unknown>>;
      };
      const put = bundle.operations.find(
        (op) => op["memoryId"] === ana.id && op["kind"] === "record.put",
      )!;
      const forged = { ...put, after: { ...(put["after"] as object), content: BTEXT } };
      await handle().restoreSnapshot(
        {
          ...bundle,
          operations: bundle.operations.map((op) => (op === put ? forged : op)),
        } as never,
        { ...admin, allowFingerprintMismatch: true, allowOrgRehome: true } as never,
      );
      const pre = await copiesOf(handle, BTEXT);
      const receipt = await verifiablyDeleteMemory(
        administrator(handle() as MemoryStore),
        ana.id,
        FAST,
      );
      const post = await copiesOf(handle, BTEXT);
      const written = [...pre].filter(([id, bytes]) => post.get(id) !== bytes).length;
      if (process.env.H2_ADV_TABLE)
        console.log(
          `ADV_R1_PROBE\t${kind}\tpre=${pre.size}\twritten=${written}\tverified=${receipt.verified}`,
        );
      expect(pre.size, "fixture: the forged embedded entry is held").toBeGreaterThan(0);
      expect
        .soft(
          written,
          "an embedded entry that is not byte-equal to the store's own entry was written",
        )
        .toBe(0);
      expect
        .soft(receipt.verified, "verified:true while the forged entry holds its text")
        .toBe(false);
    });
  }
});
