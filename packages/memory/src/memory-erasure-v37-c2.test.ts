import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { memoryDeletionReceiptToJson, verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.7 item 3 (C2, addendum candidate 2; fi-security ruling A.2). Evidence class: deterministic fixtures through public entry points
// (verifiablyDeleteMemory over createTenantScopedMemoryStore; the stores' own put). No model, no network. Synthetic canary only.
//
// Through an org-a/owner-a tenant view, the verify's backing read meets a HIDDEN org-less (unknown organization) record in the erased record's
// place whose tag holds text. Ruling A.2: no clear-text compare across an unknown or other organization. So the verdict and the receipt bytes
// must not depend on whether that tag quotes the erased text or another text of the same length: the record is counted as held either way
// (verified:false, value-free, nothing written).

const TEXT = "ZZV37_C2 erased canary text";
const ELSE = "ZZV37_C2 benign other text";
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Scope = "workspace" | "agent" | "session";
const scopes: readonly Scope[] = ["workspace", "agent", "session"];
const viewer = {
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const { orgId: _org, ...orgless } = { ...viewer, ownerId: "owner-zz-b" };
void _org;

async function open(kind: Kind): Promise<{ legacy: MemoryStore; shared: MemoryStore }> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore();
    return { legacy: store, shared: store };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v37-c2-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json"),
    plain = kind === "file-plain" ? { encryption: false as const } : {};
  return {
    legacy: new FileMemoryStore(file, { ...plain, tenancy: "single-org" }),
    shared: new FileMemoryStore(file, { ...plain, tenancy: "multi-tenant" }),
  };
}

async function erase(
  kind: Kind,
  scope: Scope,
  quoted: string,
): Promise<{ json: string; verified: boolean }> {
  const opened = await open(kind);
  const target = await opened.shared.put({
    ...viewer,
    id: "mem_c2_target",
    scope,
    kind: "episodic",
    content: TEXT,
    tags: [],
    importance: 0.3,
  });
  const hidden = await opened.legacy.put({
    ...orgless,
    id: "mem_c2_hidden",
    scope,
    kind: "semantic",
    content: "note",
    tags: [`quote: ${quoted}`],
    importance: 0.5,
  });
  const tenant = createTenantScopedMemoryStore(
    opened.shared,
    { ...viewer },
    { tenancy: "multi-tenant" },
  );
  expect(
    (await tenant.list()).map((record) => record.id),
    "fixture: the org-less record is hidden from the view",
  ).not.toContain(hidden.id);
  const receipt = await verifiablyDeleteMemory(tenant, target.id, {
    now: () => "2026-11-27T00:00:00.000Z",
    verifyAttempts: 1,
    verifyRetryDelayMs: 0,
  });
  expect(receipt.deleted, "fixture: the view erased its own record").toBe(true);
  const json = memoryDeletionReceiptToJson(receipt) as Record<string, unknown>;
  delete json["contentSha256"];
  delete json["recordId"]; // the keyed digest and the generated id differ per store; the rest of the receipt is compared byte for byte
  return { json: JSON.stringify(json), verified: receipt.verified };
}

describe.each(kinds)(
  "C2 %s store: an unknown-organization hidden record's tag text is not compared in clear through a tenant view",
  (kind) => {
    for (const scope of scopes) {
      it(`c2 RED ${kind} ${scope}: the receipt is the same whether the org-less tag quotes the erased text or another text, and reads verified:false`, async () => {
        const quoting = await erase(kind, scope, TEXT),
          other = await erase(kind, scope, ELSE);
        expect(other.json, "receipt bytes do not depend on the unknown-org record's tag text").toBe(
          quoting.json,
        );
        expect(quoting.verified, "the unknown-org record in the place is counted as held").toBe(
          false,
        );
        expect(quoting.json).not.toContain(TEXT);
      });
    }
  },
);
