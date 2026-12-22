import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  memoryDeletionReceiptToJson,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
} from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.4 (RED agent, item rcpt = P2 bar5-C1; fi-security ruling C, STEER 4 item 6). Evidence class: deterministic fixtures through the public
// entry point verifiablyDeleteMemory over a FileMemoryStore and its tenant views (no model, no network).
//
// Rule under test: on a KEYED multi-tenant store the receipt's provenance pseudonym of an org-a record's id (writerAgentId, sessionId, reviewId) is
// not reachable by another tenant's chosen input. An org-b tenant view that puts its own records carrying guessed ids (the exact org-a id among
// them) and erases them must get no receipt pseudonym equal to the org-a one, so it cannot confirm a guess. At 42771515 the pseudonym is
// HMAC(store-wide subkey, field + "\n" + id) (memory-audit-digests.ts:226-228), the same for every tenant, so the guess equal to the org-a id
// returns the org-a pseudonym: these cells FAIL there. Regression guards (pass at 42771515): two keys give two pseudonyms for one id; unkeyed
// stores drop the three ids (RCPT-1, ruling C). Fixed per the item: the pseudonym input is bound to the record's own org (and/or a per-store salt).
// Earlier tests a fix of this kind may change (named, not edited here): memory-erasure-v32-rcpt1.test.ts "RCPT-1 File keyed E1 through a
// tenant view: the view's receipt carries the same keyed digest as the store's own, not a plain SHA-256" (asserts an org-a view digest equals an
// org-less record's digest) and, for a per-store salt, "v32 positive control RCPT-1 File keyed E1: the same key and the same id give the same
// digest, in two stores and for two records; ...".

const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const NAMES = ["writerAgentId", "sessionId", "reviewId"] as const;
type IdName = (typeof NAMES)[number];
const KEY_A = Buffer.alloc(32, 7),
  KEY_B = Buffer.alloc(32, 11);
const IDS: Record<IdName, string> = {
  writerAgentId: "agent-zzv34-rcpt-writer",
  sessionId: "dob:1987-06-23",
  reviewId: "review-zzv34-rcpt-gate",
};
const CANARY = "ZZV34_RCPT_SYNTH_CANARY Ana keeps a spare key under the third pot";
/** An org-b tenant's chosen guesses per field: the exact org-a id is among them (a small dictionary, as in the 23-probe review repro). */
const GUESSES: Record<IdName, readonly string[]> = {
  writerAgentId: ["agent-zzv34-rcpt-other", IDS.writerAgentId, "agent-zzv34-rcpt-writer2"],
  sessionId: [
    "dob:1987-06-21",
    "dob:1987-06-22",
    IDS.sessionId,
    "dob:1987-06-24",
    "dob:1987-06-25",
  ],
  reviewId: ["review-zzv34-rcpt-other", IDS.reviewId, "review-zzv34-rcpt-gate2"],
};
const ORG_A = { orgId: "org-a", ownerId: "owner-a", workspaceId: "ws-v34" };
const ORG_B_SAME_IDS = { orgId: "org-b", ownerId: "owner-a", workspaceId: "ws-v34" }; // only the organization differs
const ORG_B_OTHER = { orgId: "org-b", ownerId: "owner-b", workspaceId: "ws-v34-b" };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

type Kind = "inmemory" | "file-keyed" | "file-plain";
async function open(kind: Kind, key: Buffer = KEY_A): Promise<MemoryStore> {
  if (kind === "inmemory")
    return new InMemoryMemoryStore({ tenancy: "multi-tenant" }) as unknown as MemoryStore;
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v34-rcpt-"));
  dirs.push(dir);
  const encryption = kind === "file-plain" ? (false as const) : { key: key.toString("base64") };
  return new FileMemoryStore(path.join(dir, "memory.json"), {
    encryption,
    tenancy: "multi-tenant",
  }) as unknown as MemoryStore;
}

/** The platform administrator: lists and deletes across tenants. */
function administrator(store: MemoryStore): MemoryStore {
  return new Proxy(store, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true } as unknown as Parameters<MemoryStore["list"]>[1]);
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, {
            ...opts,
            allTenants: true,
            actor: { userId: "fixture-administrator" },
          } as Parameters<MemoryStore["delete"]>[1]);
      const value = Reflect.get(inner, key);
      return typeof value === "function" ? value.bind(inner) : value;
    },
  });
}

const view = (store: MemoryStore, identity: typeof ORG_A): MemoryStore =>
  createTenantScopedMemoryStore(store, identity);
const provenanceOf = (ids: Partial<Record<IdName, string>>) => ({
  protocol: "omega-memory-provenance/v0",
  source: "learning",
  writtenAt: "2026-02-03T04:05:06.789Z",
  gateStatus: "admitted",
  ...ids,
});

/** Put a workspace record of `place` with `ids` through `writer`, erase it through `eraser`; the receipt. */
async function eraseWith(
  writer: MemoryStore,
  place: typeof ORG_A,
  ids: Partial<Record<IdName, string>>,
  eraser: MemoryStore = writer,
): Promise<MemoryDeletionReceipt> {
  const record = await writer.put({
    scope: "workspace",
    ...place,
    content: CANARY,
    importance: 0.5,
    tags: [],
    metadata: { provenance: provenanceOf(ids) },
  } as Parameters<MemoryStore["put"]>[0]);
  const receipt = await verifiablyDeleteMemory(eraser, record.id, FAST);
  expect(receipt.found, "fixture: the record was found").toBe(true);
  return receipt;
}
const prov = (receipt: MemoryDeletionReceipt): Record<string, unknown> =>
  (memoryDeletionReceiptToJson(receipt).provenance ?? {}) as Record<string, unknown>;

/** Every pseudonym (of `field`) an org-b view gets back for its chosen guesses. */
async function orgBProbes(
  store: MemoryStore,
  place: typeof ORG_A,
  field: IdName,
): Promise<unknown[]> {
  const orgB = view(store, place),
    got: unknown[] = [];
  for (const guess of GUESSES[field])
    got.push(prov(await eraseWith(orgB, place, { [field]: guess }))[field]);
  return got;
}

describe("bar5-C1 keyed multi-tenant File store: an org-b tenant's chosen-input erases select no org-a pseudonym", () => {
  it.each(NAMES)(
    "(rcpt) File keyed, org-a view E1 erases a record with %s S; an org-b view (same owner and workspace ids) erasing guesses including S gets no pseudonym equal to the org-a one",
    async (field) => {
      const store = await open("file-keyed");
      const own = prov(await eraseWith(view(store, ORG_A), ORG_A, IDS))[field];
      expect(own, `${field} is a 64-hex pseudonym on a keyed store (ruling C)`).toMatch(
        /^[0-9a-f]{64}$/,
      );
      const probes = await orgBProbes(store, ORG_B_SAME_IDS, field);
      expect(
        probes.filter((value) => value === own),
        `an org-b guess of ${field} returned the org-a pseudonym (a chosen-input oracle)`,
      ).toEqual([]);
    },
  );

  it("(rcpt) File keyed, admin E1 erases the org-a record; an org-b view (other owner and workspace) erasing one record with all three exact ids gets no org-a pseudonym", async () => {
    const store = await open("file-keyed");
    const own = prov(await eraseWith(view(store, ORG_A), ORG_A, IDS, administrator(store)));
    const probe = prov(await eraseWith(view(store, ORG_B_OTHER), ORG_B_OTHER, IDS));
    for (const name of NAMES) {
      expect(own[name], `${name} is a 64-hex pseudonym on a keyed store`).toMatch(/^[0-9a-f]{64}$/);
      expect
        .soft(probe[name] === own[name], `org-b's ${name} pseudonym equals org-a's for the same id`)
        .toBe(false);
    }
  });

  it("(rcpt) regression guard: two keyed stores (two keys) give two different pseudonyms for the same id through org-a views", async () => {
    const [one, two] = await Promise.all([open("file-keyed", KEY_A), open("file-keyed", KEY_B)]);
    const a = prov(await eraseWith(view(one, ORG_A), ORG_A, IDS)),
      b = prov(await eraseWith(view(two, ORG_A), ORG_A, IDS));
    for (const name of NAMES) {
      expect(a[name], `${name} is present under key A`).toMatch(/^[0-9a-f]{64}$/);
      expect(b[name], `${name} is present under key B`).toMatch(/^[0-9a-f]{64}$/);
      expect
        .soft(a[name] === b[name], `${name} is equal under two different data keys`)
        .toBe(false);
    }
  });
});

describe.each(["inmemory", "file-plain"] as const)(
  "bar5-C1 regression guard, unkeyed multi-tenant store (%s): the ids stay dropped (RCPT-1, ruling C)",
  (kind) => {
    it(`(rcpt) ${kind}: org-a and org-b view erases carry no writerAgentId, sessionId or reviewId and no id in clear`, async () => {
      const store = await open(kind);
      for (const place of [ORG_A, ORG_B_SAME_IDS]) {
        const receipt = await eraseWith(view(store, place), place, IDS),
          json = prov(receipt),
          bytes = JSON.stringify(memoryDeletionReceiptToJson(receipt));
        for (const name of NAMES)
          expect
            .soft(Object.hasOwn(json, name), `${name} is on an unkeyed receipt (${place.orgId})`)
            .toBe(false);
        for (const id of Object.values(IDS))
          expect
            .soft(bytes.includes(id), `an id is in the receipt in clear (${place.orgId})`)
            .toBe(false);
        expect(json.source).toBe("learning");
      }
    });
  },
);
