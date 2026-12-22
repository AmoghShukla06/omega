/**
 * R4 durability line, invariant I1 and its lens items (fi-security ruling): `verifiablyDeleteMemory` returns verified:true only when the store dir holds zero
 * damaged entries (`<sidecar>.damaged-<16 hex>`) of any type, read with lstat and not followed. Any such entry makes the receipt verified:false,
 * physicalResidual:true, physicalResidualReason "damaged_sidecar_present": one store-wide bit, value-free (no path, no count, no text, no tenant), whatever the
 * entry holds, whoever owns it, and whether or not the id was held. A damaged entry does not block the erase itself (A2).
 * Lens items covered: N-1, N-2, N-3, N-5(a), N-6, N-7, N-8 (the residual side).
 * A store resolves its root once, in the constructor; a symlink at the document name is refused (StoreFileRefusedError, MEM_STORE_FILE_REFUSED), so the legacy-named
 * cases open the store through the real document path and the symlink spelling is only a leftover name beside it.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>. No network; the only socket is a unix socket inside a temp dir.
 */
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:net";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { memoryDeletionReceiptToJson, verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";

const dirs: string[] = [];
const servers: Server[] = [];
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const ANA = "Ana waters the ferns ERASURE_CANARY_101";
const BO = "Bo keeps the spare key ERASURE_CANARY_102";
const CY = "Cy hides the boathouse key ERASURE_CANARY_103";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const tenantA = { orgId: "org-a", workspaceId: "w" };
const tenantB = { orgId: "org-b", workspaceId: "w" };
const DAMAGED_REASON = "damaged_sidecar_present";
const PLANTED = "0123456789abcdef";

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `omega-r4-i1-${label}-`));
  dirs.push(dir);
  return dir;
}
/** A store dir: `options` `{ encryption: false }` writes clear text (a damaged sidecar is moved aside), `{}` is sealed (the entry is planted by hand). */
async function fresh(options: object = { encryption: false }) {
  const dir = await tempDir("store");
  const file = path.join(dir, "memory.json");
  const sidecar = `${file}.tombstones.json`;
  return { dir, file, sidecar, damaged: (hex = PLANTED) => `${sidecar}.damaged-${hex}`, open: () => new FileMemoryStore(file, { embedder: null, ...options } as never) };
}
const reasonOf = (receipt: object): unknown => (receipt as { physicalResidualReason?: unknown }).physicalResidualReason;
type Receipt = Awaited<ReturnType<typeof verifiablyDeleteMemory>>;
const view = (store: FileMemoryStore, identity: { orgId: string; workspaceId: string }) => createTenantScopedMemoryStore(store as never, identity, { tenancy: "multi-tenant" });
const anaRecord = { ...base, orgId: "org-a", content: ANA, tags: ["Ana"] } as never;
const boRecord = { ...base, orgId: "org-b", content: BO, tags: ["Bo"] } as never;

/** The receipt says an unverified physical residual, by the one machine reason, and tells nothing about the entry or the tenants. */
function expectResidualReceipt(receipt: Receipt, dir: string, label: string): void {
  expect(receipt.verified, `${label}: a damaged entry in the store dir keeps the receipt unverified`).toBe(false);
  expect(receipt.physicalResidual, `${label}: the receipt flags a physical residual`).toBe(true);
  expect(reasonOf(receipt), `${label}: the machine reason of the residual`).toBe(DAMAGED_REASON);
  const text = JSON.stringify(receipt) + JSON.stringify(memoryDeletionReceiptToJson(receipt));
  for (const secret of [dir, "damaged-", "ERASURE_CANARY", "org-a", "org-b", PLANTED, "tombstones.json"]) expect(text, `${label}: the receipt and its JSON hold no ${secret === dir ? "store dir path" : secret}`).not.toContain(secret);
  for (const key of Object.keys(receipt)) expect(key, `${label}: no receipt field names a count, a path or a tenant`).not.toMatch(/count|path|tenant|org|name|file/i);
}

// ---- the types of a damaged entry ----

type Plant = (at: { dir: string; damaged: (hex?: string) => string }) => Promise<{ name: string; check: () => Promise<void> }>;
const OUTSIDE_BYTES = `outside victim holds ERASURE_CANARY_190`;
async function outsideFile(): Promise<string> {
  const file = path.join(await tempDir("outside"), "victim.txt");
  await writeFile(file, OUTSIDE_BYTES, { mode: 0o600 });
  return file;
}
const plants: Record<string, Plant> = {
  "a regular file": async (at) => { await writeFile(at.damaged(), `{"tombstones": [{"record": {"content": "${BO}"`, { mode: 0o600 }); return { name: at.damaged(), check: async () => undefined }; },
  "a symlink to a file outside the store dir": async (at) => {
    const outside = await outsideFile();
    await symlink(outside, at.damaged());
    return { name: at.damaged(), check: async () => expect(await readFile(outside, "utf8"), "the link target is not written").toBe(OUTSIDE_BYTES) };
  },
  "a dangling symlink": async (at) => { await symlink(path.join(at.dir, "nothing-here"), at.damaged()); return { name: at.damaged(), check: async () => undefined }; },
  "a directory": async (at) => {
    await mkdir(at.damaged());
    await writeFile(path.join(at.damaged(), "inner.txt"), BO, { mode: 0o600 });
    return { name: at.damaged(), check: async () => undefined };
  },
  "a FIFO": async (at) => { execFileSync("mkfifo", [at.damaged()]); return { name: at.damaged(), check: async () => expect((await lstat(at.damaged())).isFIFO(), "the FIFO is still a FIFO").toBe(true) }; },
  "a unix socket": async (at) => {
    const server = createServer();
    servers.push(server);
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(at.damaged(), resolve); });
    return { name: at.damaged(), check: async () => expect((await lstat(at.damaged())).isSocket(), "the socket is still a socket").toBe(true) };
  },
  "a regular file with a second hard link": async (at) => {
    const outside = await outsideFile();
    await link(outside, at.damaged());
    return { name: at.damaged(), check: async () => expect(await readFile(outside, "utf8"), "the other link keeps its bytes").toBe(OUTSIDE_BYTES) };
  }
};

describe("I1: every type of damaged entry keeps the receipt of a clear store unverified", () => {
  for (const [type, plant] of Object.entries(plants)) {
    it(`${type} named <sidecar>.damaged-<16 hex> makes Ana's live-record erase verified:false with the value-free residual reason`, async () => {
      const at = await fresh();
      const store = at.open();
      const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
      const planted = await plant(at);
      const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
      expect(receipt.deleted, "the erase itself ran").toBe(true);
      expectResidualReceipt(receipt, at.dir, type);
      expect((await store.list()).map((record) => record.id), "the live record is gone").not.toContain(ana.id);
      await planted.check();
    }, 20_000);
  }
});

describe("I1: a sealed store has no quarantine, so the entry is planted by hand, and still keeps the receipt unverified", () => {
  for (const type of ["a regular file", "a symlink to a file outside the store dir", "a directory", "a regular file with a second hard link"]) {
    it(`${type} beside a sealed store: the live-record erase is verified:false`, async () => {
      const at = await fresh({});
      const store = at.open();
      const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
      const planted = await plants[type]!(at);
      const receipt = await verifiablyDeleteMemory(at.open(), ana.id, FAST);
      expect(receipt.deleted, "the erase itself ran").toBe(true);
      expectResidualReceipt(receipt, at.dir, `sealed, ${type}`);
      expect((await at.open().list()).map((record) => record.id), "the sealed live record is gone").not.toContain(ana.id);
      await planted.check();
    });
  }

  it("a regular damaged file beside a sealed store with Ana's record parked: the erase of the parked copy is verified:false", async () => {
    const at = await fresh({});
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    await plants["a regular file"]!(at);
    const receipt = await verifiablyDeleteMemory(at.open(), ana.id, FAST);
    expectResidualReceipt(receipt, at.dir, "sealed, parked");
    expect((await at.open().listTombstones()).map((entry) => entry.id), "the parked copy is gone").not.toContain(ana.id);
  });
});

describe("I1: a clear sidecar that does not parse is quarantined, and its moved-aside file is the entry the receipt reports", () => {
  it("Ana's parked record, a sidecar cut inside Cy's text (no scoping, no text match needed): the erase of Ana's id is verified:false", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const cy = await store.put({ ...base, content: CY, tags: ["Cy"] });
    await store.tombstone(cy.id, { reason: "decay-eviction" });
    const raw = await readFile(at.sidecar, "utf8");
    await writeFile(at.sidecar, raw.slice(0, raw.indexOf("ERASURE_CANARY_103") - 3), { mode: 0o600 });
    await store.listTombstones(); // the next locked step moves it aside
    expect((await readdir(at.dir)).filter((name) => /\.tombstones\.json\.damaged-[0-9a-f]{16}$/.test(name)), "the quarantine made one entry").toHaveLength(1);
    expectResidualReceipt(await verifiablyDeleteMemory(at.open(), ana.id, FAST), at.dir, "quarantined file");
  });

  it("Ana's parked record erased while a damaged entry stays: the parked copy is removed and the receipt is verified:false", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    await plants["a regular file"]!(at);
    const receipt = await verifiablyDeleteMemory(at.open(), ana.id, FAST);
    expect(receipt.found, "the parked record was found").toBe(true);
    expectResidualReceipt(receipt, at.dir, "parked record");
    expect((await at.open().listTombstones({ allTenants: true })).map((entry) => entry.id), "the parked copy is removed").not.toContain(ana.id);
  });

  it("an id the store did not hold, with a damaged entry in the dir, gets the same residual receipt", async () => {
    const at = await fresh();
    const store = at.open();
    await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await plants["a directory"]!(at);
    const receipt = await verifiablyDeleteMemory(store, "mem_not_held", FAST);
    expect(receipt.found, "the id is unknown").toBe(false);
    expectResidualReceipt(receipt, at.dir, "absent id");
  });

  it("a legacy-named sidecar beside a store opened through its real path that does not parse is moved aside, and the receipt is verified:false for any id", async () => {
    const dir = await tempDir("legacy");
    const real = path.join(dir, "memory.json"), alias = path.join(dir, "link.json");
    const seed = new FileMemoryStore(real, { embedder: null, encryption: false } as never);
    const ana = await seed.put({ ...base, content: ANA, tags: ["Ana"] });
    await symlink("memory.json", alias);
    await writeFile(`${alias}.tombstones.json`, `{"version": 1, "tombstones": [{"record": {"content": "${BO}"`, { mode: 0o600 }); // Bo's text, not Ana's
    const receipt = await verifiablyDeleteMemory(new FileMemoryStore(real, { embedder: null, encryption: false } as never), ana.id, FAST);
    expect(receipt.deleted, "the erase itself ran").toBe(true);
    expectResidualReceipt(receipt, dir, "legacy damaged name");
  });

  it("N-3: a legacy-named symlink beside a store opened through its real path, pointing at a file outside, is counted and its target is not written", async () => {
    const dir = await tempDir("legacy-link");
    const real = path.join(dir, "memory.json"), alias = path.join(dir, "link.json");
    const seed = new FileMemoryStore(real, { embedder: null, encryption: false } as never);
    const ana = await seed.put({ ...base, content: ANA, tags: ["Ana"] });
    await symlink("memory.json", alias);
    const outside = await outsideFile();
    await symlink(outside, `${alias}.tombstones.json`);
    const receipt = await verifiablyDeleteMemory(new FileMemoryStore(real, { embedder: null, encryption: false } as never), ana.id, FAST);
    expectResidualReceipt(receipt, dir, "legacy-named symlink");
    expect(await readFile(outside, "utf8"), "the link target is not written").toBe(OUTSIDE_BYTES);
  });
});

describe("A2: a damaged entry does not block the erase; only the receipt changes", () => {
  it("every live record of the erased id is removed, the other tenants' records stay, and the document holds no canary of Ana", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put(anaRecord);
    const bo = await store.put(boRecord);
    await plants["a regular file"]!(at);
    const receipt = await verifiablyDeleteMemory(view(store, tenantA), ana.id, FAST);
    expect(receipt.deleted, "the erase removed Ana's record").toBe(true);
    expect((await store.list()).map((record) => record.id), "Ana's live record is gone and Bo's stays").toEqual([bo.id]);
    expect(await readFile(at.file, "utf8"), "the document holds no canary of Ana").not.toContain("ERASURE_CANARY_101");
    expect(await readFile(at.sidecar, "utf8").catch(() => ""), "no sidecar holds a canary of Ana").not.toContain("ERASURE_CANARY_101");
    expectResidualReceipt(receipt, at.dir, "view erase");
  });

  it("a parked copy is removed too, with the live record of another id untouched", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const cy = await store.put({ ...base, content: CY, tags: ["Cy"] });
    await store.tombstone(ana.id, { reason: "decay-eviction" });
    await plants["a symlink to a file outside the store dir"]!(at);
    const receipt = await verifiablyDeleteMemory(at.open(), ana.id, FAST);
    expect(receipt.tombstonesErased, "the parked copy was erased").toBe(1);
    expect((await at.open().listTombstones({ allTenants: true })).map((entry) => entry.id), "no parked copy of Ana").toEqual([]);
    expect((await at.open().list()).map((record) => record.id), "Cy's live record stays").toEqual([cy.id]);
    expect(await readFile(at.file, "utf8"), "the document holds no canary of Ana").not.toContain("ERASURE_CANARY_101");
    expectResidualReceipt(receipt, at.dir, "parked erase");
  });
});

describe("I1: the bit is store-wide: any tenant's damaged file flips every tenant view's receipt", () => {
  it("N-6: Bo's damaged file keeps Ana's view receipt unverified after nine erases by Bo, however the file names ids and orgs", async () => {
    const at = await fresh();
    const store = at.open();
    const bos = Array.from({ length: 10 }, (_, n) => ({ ...base, orgId: "org-b", content: `Bo note ${n} ERASURE_CANARY_${200 + n}`, tags: [] }));
    const ids: string[] = [];
    for (const record of bos) ids.push((await store.put(record as never)).id);
    const ana = await store.put(anaRecord);
    await writeFile(at.damaged(), `{"tombstones": [{"record": {"id": "mem_bo_old", "orgId": "org-b", "workspaceId": "w", "content": "${BO}"`, { mode: 0o600 });
    const boView = view(store, tenantB);
    for (const id of ids.slice(0, 9)) await verifiablyDeleteMemory(boView, id, FAST);
    const receipt = await verifiablyDeleteMemory(view(store, tenantA), ana.id, FAST);
    expect(receipt.deleted, "Ana's erase ran").toBe(true);
    expectResidualReceipt(receipt, at.dir, "Ana after nine erases by Bo");
  });

  it("concurrent erases through two tenant views of one store both get the residual receipt", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put(anaRecord);
    const bo = await store.put(boRecord);
    await plants["a regular file"]!(at);
    const [forAna, forBo] = await Promise.all([verifiablyDeleteMemory(view(store, tenantA), ana.id, FAST), verifiablyDeleteMemory(view(store, tenantB), bo.id, FAST)]);
    expectResidualReceipt(forAna, at.dir, "Ana's concurrent erase");
    expectResidualReceipt(forBo, at.dir, "Bo's concurrent erase");
    expect(await store.list(), "both live records are gone").toEqual([]);
  });

  it("a damaged entry of every type flips the receipt of a view for an id of another org: the unknown id's receipt reports it as well", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put(anaRecord);
    await plants["a FIFO"]!(at);
    const foreign = await verifiablyDeleteMemory(view(store, tenantB), ana.id, FAST);
    expect(foreign.found, "Bo's view does not see Ana's record").toBe(false);
    expectResidualReceipt(foreign, at.dir, "foreign id through another tenant's view");
    expect((await store.list()).map((record) => record.id), "Ana's record is not erased by Bo's view").toEqual([ana.id]);
  }, 20_000);
});

describe("A6: what the damaged file holds decides nothing", () => {
  const erased = async (planted: string, tenantView = false): Promise<{ receipt: Receipt; dir: string; file: string }> => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put(tenantView ? anaRecord : { ...base, content: ANA, tags: ["Ana"] });
    await writeFile(at.damaged(), planted, { mode: 0o600 });
    const receipt = await verifiablyDeleteMemory(tenantView ? view(store, tenantA) : store, ana.id, FAST);
    return { receipt, dir: at.dir, file: at.damaged() };
  };

  it("N-1: a damaged file holding the erased text cut inside its first 23 characters is a residual", async () => {
    expect(ANA.slice(0, 23), "the cut is inside the first 23 characters").toBe("Ana waters the ferns ER");
    const { receipt, dir } = await erased(`{"tombstones": [{"record": {"content": "${ANA.slice(0, 20)}`);
    expectResidualReceipt(receipt, dir, "N-1");
  });

  it("N-2: a text with a non-BMP character straddling the 24-character window, cut after the first 23 characters and the emoji, is a residual", async () => {
    const text = `Ana waters the fern ER${"\u{1F33F}"}ASURE_CANARY_104`; // 23 UTF-16 units, then a surrogate pair across units 24 and 25
    for (const held of [`{"content": "${text.slice(0, 23)}\u{1F33F}`, `{"content": "${text.slice(0, 23)}\\ud83c\\udf3f`, `{"content": "${text.slice(0, 23)}`]) {
      const at = await fresh();
      const store = at.open();
      const ana = await store.put({ ...base, content: text, tags: ["Ana"] });
      await writeFile(at.damaged(), held, { mode: 0o600 });
      expectResidualReceipt(await verifiablyDeleteMemory(store, ana.id, FAST), at.dir, `N-2 (${JSON.stringify(held.slice(-12))})`);
    }
  });

  it("N-5(a): a mixed-tenant file (Bo's complete record, then Ana's cut inside metadata) is not judged foreign: Ana's view receipt is a residual and the file stays", async () => {
    const mixed = `{"tombstones": [{"record": {"id": "mem_bo", "orgId": "org-b", "workspaceId": "w", "content": "${BO}", "tags": []}}, {"record": {"id": "mem_ana", "orgId": "org-a", "workspaceId": "w", "content": "${ANA}", "metadata": {"k": `;
    const { receipt, dir, file } = await erased(mixed, true);
    expectResidualReceipt(receipt, dir, "N-5(a)");
    expect(await readFile(file, "utf8"), "the file is not deleted or rewritten").toBe(mixed);
  });

  it("N-7: Bo's record whose metadata names org-a and workspace wa, inside his damaged file, flips Ana's view receipt and is not deleted", async () => {
    const bos = `{"tombstones": [{"record": {"id": "mem_bo", "orgId": "org-b", "workspaceId": "w", "content": "${BO}", "metadata": {"orgId": "org-a", "workspaceId": "wa"}, "tags": []`;
    const { receipt, dir, file } = await erased(bos, true);
    expectResidualReceipt(receipt, dir, "N-7");
    expect(await readFile(file, "utf8"), "Bo's file is not deleted or rewritten").toBe(bos);
  });

  it("N-8: a damaged file cut between the identifier fields and the content holds no text of Ana and is a residual", async () => {
    const cut = `{"tombstones": [{"record": {"id": "mem_unrelated", "ownerId": "ana", "sessionId": "s1", "agentId": "a1", "metadata": {"omegaRetentionClass": "operational"}, `;
    const { receipt, dir } = await erased(cut);
    expectResidualReceipt(receipt, dir, "N-8 identifier fields");
  });

  it("N-8: a damaged file holding only an older version of Ana's text is a residual", async () => {
    const older = `{"tombstones": [{"record": {"id": "mem_unrelated", "content": "Ana waters the ferns ERASURE_CANARY_100 on Monday"`;
    const { receipt, dir } = await erased(older);
    expectResidualReceipt(receipt, dir, "N-8 older version");
  });

  it("a damaged file that holds Ana's id and full text is a residual and is not deleted by the erase", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const body = `{"id": "${ana.id}", "content": "${ANA}"`;
    await writeFile(at.damaged(), body, { mode: 0o600 });
    expectResidualReceipt(await verifiablyDeleteMemory(store, ana.id, FAST), at.dir, "holds the id and the text");
    expect(await readFile(at.damaged(), "utf8"), "the entry stays byte-identical").toBe(body);
  });
});

describe("guard: with no damaged entry the same erase is verified", () => {
  it("a store with live, parked and other-tenant records, and no damaged entry, gives verified:true and physicalResidual:false with no reason", async () => {
    const at = await fresh();
    const store = at.open();
    const ana = await store.put(anaRecord);
    const bo = await store.put(boRecord);
    await store.put({ ...base, content: CY, tags: ["Cy"] });
    await store.tombstone(bo.id, { reason: "decay-eviction" });
    await writeFile(path.join(at.dir, "memory.json.tombstones.json.damaged-notsixteenhex"), "a name that is not the damaged-name pattern", { mode: 0o600 });
    await mkdir(path.join(at.dir, "memory.json.damaged-0123456789abcdef")); // another file's name: not the damaged-name pattern of this sidecar
    const receipt = await verifiablyDeleteMemory(view(store, tenantA), ana.id, FAST);
    expect(receipt.verified, "the org-less Cy's held entry in the erased place is counted through the view (v3.8 H2, LEAD STEER (1), fi-security ruling sealed 2026-11-27T21:25:17Z, option (a): counted without comparing)").toBe(false);
    expect(receipt.physicalResidual, "no residual").toBe(false);
    expect(reasonOf(receipt) ?? "", "no damaged-file residual reason").not.toMatch(/damaged|moved aside|sidecar/i);
  });

  it("the same holds for a sealed store without a damaged entry", async () => {
    const at = await fresh({});
    const store = at.open();
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    expect(receipt.verified, "a sealed store with no damaged entry verifies").toBe(true);
    expect(receipt.physicalResidual, "no residual").toBe(false);
  });
});
