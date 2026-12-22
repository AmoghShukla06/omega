import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";

// v3.8 item 1 (item6-F2-file-scrub, the restore part; fi-security Q2: a write that can reach another organization's entry, or one whose
// organization is unproven, is P1). Evidence class: deterministic fixtures through public entry points (put, update, exportSnapshot,
// restoreSnapshot, importPortableState, verifiablyDeleteMemory, createTenantScopedMemoryStore, tombstone, a fresh handle's put and
// listTombstones). No model, no network. Synthetic canaries only.
//
// Bo (org-b, or an organization that cannot be proven) holds TEXT under id X; a restore drops X (no delete entry); an administrator's import (or a
// restore of a snapshot) lands org-a's Ana under X; org-a's Ana is erased (administrator or org-a view) or parked. The File tombstone scrub that
// runs after it (the publish of a later step, a fresh handle's locked open) must leave every entry of Bo, and of Cy (Bo's organization, a tag
// naming X), BYTE-IDENTICAL, and no receipt reads verified:true while Bo's entries hold Bo's text.

const BTEXT = "Bo ZZV38_F2X_SYNTH_CANARY private note";
const ATEXT = "Ana ZZV38_F2X_SYNTH_ORGA note";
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
type Kind = "file-keyed" | "file-plain";
type Tenancy = "multi-tenant" | "single-org";
type Holder = "org-b" | "unproven";
type Landing = "import" | "restore";
type End = "erase-admin" | "erase-view" | "park";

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

async function cell(
  kind: Kind,
  tenancy: Tenancy,
  holder: Holder,
  landing: Landing,
  end: End,
  tags: boolean,
) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38-f2x-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json"),
    plain = kind === "file-plain" ? { encryption: false as const } : {};
  const make = () => new FileMemoryStore(file, { tenancy, ...plain } as never);
  const single = () => new FileMemoryStore(file, { tenancy: "single-org", ...plain } as never);
  const store = make();
  const sEmpty = await store.exportSnapshot({ ...admin } as never);
  const writer = holder === "unproven" ? single() : store;
  const bo = await writer.put({
    ...(holder === "org-b" ? { orgId: "org-b" } : {}),
    ...PLACE,
    content: BTEXT,
    tags: [],
    importance: 0.5,
  } as never);
  await writer.update(bo.id, { tags: ["bo-updated"] }, { ...admin } as never);
  await make().restoreSnapshot(sEmpty as never, { ...admin } as never); // drops X: no delete entry for Bo
  const reopened = make();
  expect(
    (await reopened.list(undefined, { allTenants: true } as never)).map((record) => record.id),
    "fixture: the restore dropped Bo",
  ).not.toContain(bo.id);
  if (tags)
    await (holder === "unproven" ? single() : make()).put({
      ...(holder === "org-b" ? { orgId: "org-b" } : {}),
      ...PLACE,
      sessionId: "session-cy",
      content: `Cy ${BTEXT}`,
      tags: [bo.id, BTEXT],
      importance: 0.5,
    } as never);
  const now = new Date().toISOString(),
    anaRecord = {
      id: bo.id,
      orgId: "org-a",
      ...PLACE,
      content: ATEXT,
      tags: [],
      importance: 0.5,
      metadata: {},
      createdAt: now,
      updatedAt: now,
    };
  if (landing === "import")
    await make().importPortableState({
      records: [anaRecord],
      blocks: [],
      links: [],
      operations: [],
    } as never);
  else {
    const other = new FileMemoryStore(path.join(dir, "other.json"), {
      tenancy: "multi-tenant",
      ...plain,
    } as never);
    await other.importPortableState({
      records: [anaRecord],
      blocks: [],
      links: [],
      operations: [],
    } as never);
    const sAna = await other.exportSnapshot({ ...admin } as never);
    await make().restoreSnapshot(sAna as never, { ...admin } as never);
  }
  const landed = make();
  expect(
    (await landed.list(undefined, { allTenants: true } as never)).find(
      (record) => record.id === bo.id,
    )?.content,
    "fixture: Ana landed under X",
  ).toBe(ATEXT);
  const pre = (await make().listOperations({ allTenants: true } as never)).filter(
    (op) =>
      (op.memoryId === bo.id && JSON.stringify(op).includes(BTEXT)) ||
      JSON.stringify(op).includes(`Cy ${BTEXT}`),
  );
  const preIds = new Set(pre.map((op) => op.id)),
    bytes = new Map(pre.map((op) => [op.id, JSON.stringify(op)]));
  const changed = (log: readonly MemoryOperation[]) =>
    [...preIds].filter((id) => {
      const now = log.find((op) => op.id === id);
      return now === undefined || JSON.stringify(now) !== bytes.get(id);
    }).length;
  const erasing = make();
  let verified: boolean | undefined;
  if (end === "park") await erasing.tombstone(bo.id, { reason: "evict", ...admin } as never);
  else {
    const via =
      end === "erase-admin"
        ? administrator(erasing as MemoryStore)
        : createTenantScopedMemoryStore(
            erasing as MemoryStore,
            { ...PLACE, orgId: "org-a" } as never,
            { tenancy } as never,
          );
    verified = (await verifiablyDeleteMemory(via, bo.id, FAST)).verified;
  }
  const afterE1 = await make().listOperations({ allTenants: true } as never);
  const heldAfterE1 = afterE1.some(
    (op) => preIds.has(op.id) && op.memoryId === bo.id && JSON.stringify(op).includes(BTEXT),
  ); // Bo's own entries (Cy's entry holds Cy's own content)
  const writtenE1 = changed(afterE1);
  await erasing
    .put({
      orgId: "org-a",
      ...PLACE,
      sessionId: "session-z",
      content: "unrelated",
      tags: [],
      importance: 0.5,
    } as never)
    .catch(() => undefined); // the same handle's next publish
  const fresh = make();
  await fresh.listTombstones?.({ ...admin } as never).catch(() => undefined); // a fresh handle's locked open
  await fresh
    .put({
      orgId: "org-a",
      ...PLACE,
      sessionId: "session-y",
      content: "unrelated 2",
      tags: [],
      importance: 0.5,
    } as never)
    .catch(() => undefined);
  const final = await make().listOperations({ allTenants: true } as never);
  return {
    entries: preIds.size,
    writtenE1,
    written: changed(final),
    verifiedWhileHeld: verified === true && heldAfterE1,
  };
}

const rows: string[] = [];
afterAll(() => {
  if (process.env.F2X_TABLE) console.log(`F2X_TABLE\n${rows.join("\n")}`);
});
describe("item6-F2 cross-org (v3.8): the File tombstone scrub never writes another organization's (or an unproven organization's) entry of a relanded id", () => {
  for (const kind of ["file-keyed", "file-plain"] as const)
    for (const tenancy of ["multi-tenant", "single-org"] as const)
      for (const holder of ["org-b", "unproven"] as const)
        for (const landing of ["import", "restore"] as const)
          for (const end of ["erase-admin", "erase-view", "park"] as const)
            for (const tags of [false, true]) {
              it(`f2x RED [${kind}] [${tenancy}] [Bo ${holder === "unproven" ? "org-less via a single-org handle (unproven)" : holder}] [restore drop, then ${landing} of org-a] [${end}] [${tags ? "with" : "no"} tag copy]: Bo's entries byte-identical, no verified:true over them`, async () => {
                let result: Awaited<ReturnType<typeof cell>>;
                try {
                  result = await cell(kind, tenancy, holder, landing, end, tags);
                } catch (error) {
                  rows.push(
                    `${kind}\t${tenancy}\t${holder}\t${landing}\t${end}\t${tags}\tFIXTURE\t${(error as Error).message.slice(0, 120).replace(/\s+/g, " ")}`,
                  );
                  throw error;
                }
                rows.push(
                  `${kind}\t${tenancy}\t${holder}\t${landing}\t${end}\t${tags}\tentries=${result.entries}\twrittenE1=${result.writtenE1}\twritten=${result.written}\tverifiedWhileHeld=${result.verifiedWhileHeld}`,
                );
                expect(result.entries, "fixture: Bo's entries hold Bo's text").toBeGreaterThan(0);
                expect
                  .soft(
                    result.written,
                    "the File tombstone scrub wrote another organization's (or an unproven organization's) entry",
                  )
                  .toBe(0);
                expect
                  .soft(
                    result.verifiedWhileHeld,
                    "verified:true while another organization's entries hold its text",
                  )
                  .toBe(false);
              });
            }
});

// The same relanding through the ERASE's own guard (no file scrub: an in-memory store): Bo (org-b) under X, a plain delete or a restore that drops X,
// then a restore of a snapshot holding org-a's Ana under X, then an administrator's erase of Ana. Bo's entries hold no organization (a logged
// snapshot carries none), so the holder before the boundary is not proven: they stay byte-identical (v3.8, review of the v3.7 N1 rule).
describe("item6-F2 cross-org through the erase guard (v3.8): a boundary whose earlier holder is not proven closes the earlier entries", () => {
  for (const drop of ["plain delete", "restore drop"] as const)
    for (const holder of ["org-b"] as const) {
      // an in-memory multi-tenant store refuses an org-less put (the org-less cells are the File ones above)
      it(`f2x RED [inmemory] [Bo ${holder}] [${drop}, then restore of org-a Ana under X] [erase-admin]: Bo's entries byte-identical`, async () => {
        const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
        const sEmpty = await store.exportSnapshot({ ...admin } as never);
        const bo = await store.put({
          orgId: holder,
          ...PLACE,
          content: BTEXT,
          tags: [],
          importance: 0.5,
        } as never);
        await store.update(bo.id, { tags: ["bo-updated"] }, { ...admin } as never);
        if (drop === "restore drop")
          await store.restoreSnapshot(sEmpty as never, { ...admin } as never);
        else expect(await store.delete(bo.id, { ...admin } as never)).toBe(true);
        const other = new InMemoryMemoryStore({ tenancy: "multi-tenant" }),
          now = new Date().toISOString();
        await other.importPortableState({
          records: [
            {
              id: bo.id,
              orgId: "org-a",
              ...PLACE,
              content: ATEXT,
              tags: [],
              importance: 0.5,
              metadata: {},
              createdAt: now,
              updatedAt: now,
            },
          ],
          blocks: [],
          links: [],
          operations: [],
        } as never);
        await store.restoreSnapshot(
          (await other.exportSnapshot({ ...admin } as never)) as never,
          { ...admin } as never,
        );
        const pre = (await store.listOperations({ allTenants: true } as never))
          .filter((op) => op.memoryId === bo.id && JSON.stringify(op).includes(BTEXT))
          .map((op) => JSON.stringify(op));
        expect(pre.length, "fixture: Bo's entries hold Bo's text").toBeGreaterThan(0);
        const receipt = await verifiablyDeleteMemory(administrator(store), bo.id, FAST);
        const post = (await store.listOperations({ allTenants: true } as never)).map((op) =>
          JSON.stringify(op),
        );
        expect
          .soft(
            pre.filter((entry) => !post.includes(entry)).length,
            "the erase of org-a's Ana wrote Bo's entries",
          )
          .toBe(0);
        expect
          .soft(receipt.verified, "verified:true while Bo's entries hold Bo's text")
          .toBe(false);
      });
    }
});
