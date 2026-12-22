/**
 * S4b (L3 of S4's second verification, ruled 2026-10-21: fail closed). Organizations reuse owner, workspace, agent
 * and session ids, so an identity that names one of them but no organization fixes no tenant. Before S4b,
 * `delete(id, { identity: { ownerId: "ada" } })` deleted ada's `user` note in acme and in globex alike.
 *
 * - A delete whose identity names `ownerId`, `workspaceId`, `agentId` or `sessionId` and no `orgId` (absent, `null` or
 *   `""`) is refused with `MemoryScopeError` (code `MEMORY_SCOPE`; its first name, `MemoryDeleteScopeError`, is the same class) naming the missing `orgId`, before the
 *   store reads anything, so a known id and an unknown one get the same refusal. It runs over the in-memory and file
 *   stores, a backend driver (SQLite) and the tenant view.
 * - A record is an identity's own only when it names the identity's organization too. A record that names no
 *   organization is any organization's to see, so only the administrator deletes it.
 * - Deleting across organizations takes `allTenants: true`, the platform administrator's option. A store that keeps an
 *   operation log takes it on the store itself, with an actor, and its `record.delete` entry records the actor and the
 *   count. The tenant view refuses it, and so does a store with no operation log, since nothing would record the audit.
 *
 * Every refusal has a positive twin: the same identity with its organization deletes its own record and only that.
 *
 * This is the rule of a `multi-tenant` store, so every store here is created with `tenancy: "multi-tenant"`, and the
 * views take the store's tenancy. `memory-delete-tenancy-mode.test.ts` covers the `single-org` default and the switch.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MEMORY_SUPERSEDES_METADATA_KEY,
  SqliteVectorMemoryStore,
  createTenantScopedMemoryStore,
  type MemoryDeleteOptions,
  type MemoryRecord,
  type MemoryScopeIdentity,
  type MemoryStore,
  createMemoryRecord,
  memorySnapshotBundleFingerprint,
  type MemorySnapshotBundle
} from "./index.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-delete-org-scope-"));
  dirs.push(dir);
  return dir;
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
type Operation = { kind: string; memoryId?: string; actorUserId?: string; actorAgentId?: string; metadata?: unknown };

const base = { tags: ["s4b"], importance: 0.5 };
const CORPUS: readonly RecordInput[] = [
  { ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME user note" },
  { ...base, scope: "user", ownerId: "ada", orgId: "globex", content: "ADA-GLOBEX user note" },
  { ...base, scope: "user", ownerId: "bob", orgId: "acme", content: "BOB-ACME user note" },
  { ...base, scope: "workspace", workspaceId: "wsA", orgId: "acme", content: "WSA-ACME workspace note" },
  { ...base, scope: "workspace", workspaceId: "wsA", orgId: "globex", content: "WSA-GLOBEX workspace note" },
  { ...base, scope: "agent", agentId: "bot", orgId: "acme", workspaceId: "wsA", content: "BOT-ACME agent note" },
  { ...base, scope: "agent", agentId: "bot", orgId: "globex", content: "BOT-GLOBEX agent note" },
  { ...base, scope: "session", sessionId: "s1", ownerId: "ada", orgId: "acme", content: "S1-ADA-ACME session note" },
  { ...base, scope: "session", sessionId: "s1", ownerId: "ada", orgId: "globex", content: "S1-ADA-GLOBEX session note" },
  { ...base, scope: "org", orgId: "acme", content: "ACME org note" },
  // Records that name no organization: every organization's ada (or bot) sees them.
  { ...base, scope: "user", ownerId: "ada", content: "ADA-NO-ORG user note" },
  { ...base, scope: "agent", agentId: "bot", content: "BOT-NO-ORG agent lesson" },
  { ...base, scope: "global", content: "SHARED handbook" }
];

interface Factory {
  readonly name: string;
  /** Whether the store keeps an operation log, and so takes the administrator's `allTenants: true`. */
  readonly logged: boolean;
  create(): Promise<MemoryStore>;
}

const NO_LEGS = { embedder: null, lexical: null, tenancy: "multi-tenant" } as const;

/**
 * A `multi-tenant` store's `put` refuses a record that names no `orgId`, so a corpus holding such records is
 * seeded as the platform administrator: on a `multi-tenant` store each record is minted as `put` mints it, then written with
 * the store's exact write (`putExact`, the drivers) or one snapshot restore (the in-memory, file and SQLite stores).
 */
async function putAllAsAdministrator(store: MemoryStore, inputs: ReadonlyArray<Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">>): Promise<MemoryRecord[]> {
  const written: MemoryRecord[] = [];
  if ((store as { readonly tenancy?: unknown }).tenancy !== "multi-tenant") {
    for (const input of inputs) written.push(await store.put(input));
    return written;
  }
  const records = inputs.map((input) => createMemoryRecord(input));
  const exact = (store as { putExact?: (given: MemoryRecord) => Promise<MemoryRecord> }).putExact;
  if (typeof exact === "function") {
    for (const record of records) written.push(await exact.call(store, record));
    return written;
  }
  const snapshots = store as unknown as { exportSnapshot(): Promise<MemorySnapshotBundle>; restoreSnapshot(bundle: MemorySnapshotBundle): Promise<unknown> };
  const bundle = await snapshots.exportSnapshot();
  const all = [...bundle.records, ...records];
  // A restore places records in the organizations they name only from a bundle whose sha256-v3
  // fingerprint covers each orgId, so the administrator's seed is sealed as one.
  const sealed = { ...bundle, records: all, fingerprintVersion: "sha256-v3" as const };
  await snapshots.restoreSnapshot({ ...sealed, fingerprint: memorySnapshotBundleFingerprint(sealed) });
  return records;
}

async function seeded(store: MemoryStore): Promise<MemoryStore> {
  await putAllAsAdministrator(store, CORPUS);
  return store;
}

const factories: readonly Factory[] = [
  { name: "in-memory", logged: true, create: () => seeded(new InMemoryMemoryStore(NO_LEGS)) },
  { name: "file", logged: true, create: async () => seeded(new FileMemoryStore(path.join(await scratchDir(), "memory.json"), NO_LEGS)) },
  {
    name: "sqlite-vector (a backend driver)",
    logged: false,
    create: async () => seeded(await SqliteVectorMemoryStore.open(path.join(await scratchDir(), "memory.db"), NO_LEGS))
  }
];

// The administrator's read: these stores are multi-tenant, which refuses a list with no identity (ruling on calls with no identity).
const byContent = async (store: MemoryStore, content: string): Promise<MemoryRecord> => {
  const found = (await store.list(undefined, { allTenants: true })).find((record) => record.content === content);
  if (found === undefined) throw new Error(`no record "${content}"`);
  return found;
};
const contents = async (store: MemoryStore): Promise<string[]> => (await store.list(undefined, { allTenants: true })).map((record) => record.content).sort();
const as = (identity: MemoryScopeIdentity): MemoryDeleteOptions => ({ identity });
const operations = async (store: MemoryStore): Promise<Operation[]> =>
  (await (store as unknown as { listOperations(): Promise<Operation[]> }).listOperations()).filter((entry) => entry.kind === "record.delete");

/** The refusal: a `MemoryScopeError` whose message matches `message`. */
async function refused(call: Promise<unknown>, message: RegExp, label: string): Promise<void> {
  await expect(call, label).rejects.toMatchObject({ name: "MemoryScopeError", code: "MEMORY_SCOPE" });
  await expect(call, label).rejects.toThrow(message);
}

/** Identities that name a tenant id below the organization and no organization, with the records each used to delete. */
const NO_ORG: ReadonlyArray<readonly [string, MemoryScopeIdentity, readonly string[]]> = [
  ["{ ownerId }", { ownerId: "ada" }, ["ADA-ACME user note", "ADA-GLOBEX user note", "ADA-NO-ORG user note"]],
  ["{ ownerId, orgId: null }", { ownerId: "ada", orgId: null } as unknown as MemoryScopeIdentity, ["ADA-ACME user note", "ADA-GLOBEX user note"]],
  ["{ ownerId, orgId: '' }", { ownerId: "ada", orgId: "" }, ["ADA-ACME user note", "ADA-GLOBEX user note"]],
  ["{ workspaceId }", { workspaceId: "wsA" }, ["WSA-ACME workspace note", "WSA-GLOBEX workspace note"]],
  ["{ agentId }", { agentId: "bot" }, ["BOT-ACME agent note", "BOT-GLOBEX agent note", "BOT-NO-ORG agent lesson"]],
  ["{ agentId, ownerId: carol }", { agentId: "bot", ownerId: "carol" }, ["BOT-NO-ORG agent lesson", "BOT-GLOBEX agent note"]],
  ["{ sessionId, ownerId }", { sessionId: "s1", ownerId: "ada" }, ["S1-ADA-ACME session note", "S1-ADA-GLOBEX session note"]],
  ["{ ownerId, workspaceId, agentId, sessionId }", { ownerId: "ada", workspaceId: "wsA", agentId: "bot", sessionId: "s1" }, ["ADA-ACME user note"]]
];

describe.each(factories)("a delete whose identity names no organization is refused: $name", (factory) => {
  it("L3: { ownerId: 'ada' } with no org deletes neither ada's acme note nor her globex note; it is refused, naming orgId", async () => {
    const store = await factory.create();
    const before = await contents(store);
    for (const target of ["ADA-ACME user note", "ADA-GLOBEX user note"]) {
      const record = await byContent(store, target);
      // L3 as the verifier's probe q4 ran it: the identity sees the record and, at bbf126990, deleted it. Its own list is
      // refused now too (ruling 2); the administrator's list, filtered by it, still finds the record.
      expect((await store.list(undefined, { ...as({ ownerId: "ada" }), allTenants: true })).some((seen) => seen.id === record.id), target).toBe(true);
      await refused(store.list(undefined, as({ ownerId: "ada" })), /orgId/, `${target}: its list`);
      await refused(store.delete(record.id, as({ ownerId: "ada" })), /orgId/, target);
    }
    expect(await contents(store)).toEqual(before);
  });

  it.each(NO_ORG)("%s: every id, known or not, plain or redacting, is refused before the store is read, and nothing moves", async (label, identity, targets) => {
    const store = await factory.create();
    const before = await contents(store);
    const logged = factory.logged ? (await operations(store)).length : undefined;
    for (const target of targets) {
      const record = await byContent(store, target);
      await refused(store.delete(record.id, as(identity)), /orgId/, `${label} ${target}`);
      await refused(store.delete(record.id, { ...as(identity), redactContent: true }), /orgId/, `${label} ${target} redacting`);
    }
    // An unknown id gets the same refusal, so the refusal says nothing about which ids exist.
    await refused(store.delete("mem_does_not_exist", as(identity)), /orgId/, `${label} unknown id`);
    expect(await contents(store)).toEqual(before);
    if (logged !== undefined) expect((await operations(store)).length).toBe(logged);
  });

  it("the refusal names the ids given and the missing orgId, and the class is exported", async () => {
    const store = await factory.create();
    const record = await byContent(store, "ADA-ACME user note");
    const error = await store.delete(record.id, as({ ownerId: "ada", agentId: "bot" })).then(
      () => undefined,
      (caught: unknown) => caught
    );
    const { MemoryDeleteScopeError } = (await import("./index.js")) as unknown as { MemoryDeleteScopeError?: new (...args: never[]) => Error };
    expect(MemoryDeleteScopeError).toBeTypeOf("function");
    expect(error).toBeInstanceOf(MemoryDeleteScopeError as unknown as new () => Error);
    expect(String((error as Error).message)).toMatch(/ownerId/);
    expect(String((error as Error).message)).toMatch(/agentId/);
    expect(String((error as Error).message)).toMatch(/no orgId/);
  });

  it("a record that names no organization is no identity's own: with the org named it is kept, and the administrator deletes it", async () => {
    const store = await factory.create();
    for (const [identity, target] of [
      [{ ownerId: "ada", orgId: "acme" }, "ADA-NO-ORG user note"],
      [{ ownerId: "ada", orgId: "globex" }, "ADA-NO-ORG user note"],
      [{ agentId: "bot", orgId: "acme" }, "BOT-NO-ORG agent lesson"]
    ] as const) {
      const record = await byContent(store, target);
      // The owner's user note is listed and the agent lesson is withheld (a record naming no org is no org's); neither is owned.
      expect((await store.list(undefined, as(identity))).some((seen) => seen.id === record.id), target).toBe(target === "ADA-NO-ORG user note");
      expect(await store.delete(record.id, as(identity)), `${JSON.stringify(identity)} ${target}`).toBe(false);
    }
    expect(await contents(store)).toEqual([...CORPUS.map((input) => input.content)].sort());
    // The administrator says so in a multi-tenant store (ruling on calls with no identity): a call with no identity is
    // refused, and allTenants: true with an actor deletes where an operation log records it; the SQLite driver keeps none.
    for (const target of ["ADA-NO-ORG user note", "BOT-NO-ORG agent lesson"]) {
      const id = (await byContent(store, target)).id;
      await expect(store.delete(id), target).rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED" });
      const administrator = store.delete(id, { allTenants: true, actor: { userId: "platform-admin" } });
      if (factory.logged) expect(await administrator, target).toBe(true);
      else await refused(administrator, /operation log/, target);
    }
  });

  it("the positive twins: with its organization, each identity deletes its own record in that organization and nothing else", async () => {
    const store = await factory.create();
    const twins: ReadonlyArray<readonly [MemoryScopeIdentity, string, string]> = [
      [{ ownerId: "ada", orgId: "acme" }, "ADA-ACME user note", "ADA-GLOBEX user note"],
      [{ workspaceId: "wsA", orgId: "globex" }, "WSA-GLOBEX workspace note", "WSA-ACME workspace note"],
      // The agent note also names workspace wsA, which the identity leaves out: the workspace narrows who sees a
      // record, and the identity names none, so it sees and owns the note (its tenant is acme's agent bot).
      [{ agentId: "bot", orgId: "acme" }, "BOT-ACME agent note", "BOT-GLOBEX agent note"],
      [{ sessionId: "s1", ownerId: "ada", orgId: "globex" }, "S1-ADA-GLOBEX session note", "S1-ADA-ACME session note"],
      [{ orgId: "acme" }, "ACME org note", "SHARED handbook"]
    ];
    for (const [identity, own, other] of twins) {
      const ownRecord = await byContent(store, own);
      const otherRecord = await byContent(store, other);
      expect(await store.delete(otherRecord.id, as(identity)), `${JSON.stringify(identity)} ${other}`).toBe(false);
      expect(await store.delete(ownRecord.id, as(identity)), `${JSON.stringify(identity)} ${own}`).toBe(true);
    }
    const left = await contents(store);
    for (const [, own, other] of twins) {
      expect(left).not.toContain(own);
      expect(left).toContain(other);
    }
    // An empty identity names no tenant: a multi-tenant store refuses it (ruling d), and the record stays.
    await expect(store.delete((await byContent(store, "BOB-ACME user note")).id, as({}))).rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED", operation: "delete" });
    expect(await contents(store)).toContain("BOB-ACME user note");
  });

  it("the tenant view refuses a delete or a redaction for an identity with no organization, known id or not, before reading", async () => {
    const store = await factory.create();
    const before = await contents(store);
    // The view reads the store only through `list`: the spy counts those reads, and keeps the store's tenancy.
    const inner = store as MemoryStore & { readonly tenancy?: string; redactMemoryOperations?: (id: string) => Promise<number> };
    const reads = { count: 0 };
    const spied = {
      put: (input: RecordInput, options?: MemoryDeleteOptions) => inner.put(input, options),
      search: (query: Parameters<MemoryStore["search"]>[0]) => inner.search(query),
      list: (scope?: MemoryRecord["scope"], options?: MemoryDeleteOptions) => {
        reads.count += 1;
        return inner.list(scope, options);
      },
      delete: (id: string, options?: MemoryDeleteOptions) => inner.delete(id, options),
      tenancy: inner.tenancy,
      ...(inner.redactMemoryOperations !== undefined ? { redactMemoryOperations: (id: string) => inner.redactMemoryOperations!(id) } : {})
    } as MemoryStore;
    const view = createTenantScopedMemoryStore(spied, { ownerId: "ada" });
    const redactable = view as unknown as { redactMemoryOperations?: (id: string) => Promise<number> };
    if (factory.logged) expect(redactable.redactMemoryOperations).toBeTypeOf("function");
    const known = await Promise.all(["ADA-ACME user note", "ADA-GLOBEX user note", "ADA-NO-ORG user note"].map((target) => byContent(store, target)));
    for (const [target, id] of [...known.map((record) => [record.content, record.id] as const), ["an unknown id", "mem_does_not_exist"] as const]) {
      await refused(view.delete(id), /orgId/, `view ${target}`);
      if (redactable.redactMemoryOperations !== undefined) {
        await refused(redactable.redactMemoryOperations(id), /orgId/, `view redaction ${target}`);
      }
    }
    expect(reads.count).toBe(0);
    expect(await contents(store)).toEqual(before);
    // Reads through the view are refused the same way (ruling 2): its list and its search, before the store is read.
    await refused(view.list(), /orgId/, "view list");
    await refused(view.search({ text: "note", scopes: ["user", "global"] }), /orgId/, "view search");
    expect(reads.count).toBe(0);
    // The positive twin: the view of ada in acme deletes her acme note only.
    const acme = createTenantScopedMemoryStore(store, { ownerId: "ada", orgId: "acme" });
    expect(await acme.delete((await byContent(store, "ADA-GLOBEX user note")).id)).toBe(false);
    expect(await acme.delete((await byContent(store, "ADA-NO-ORG user note")).id)).toBe(false);
    expect(await acme.delete((await byContent(store, "ADA-ACME user note")).id)).toBe(true);
    expect(await contents(store)).toEqual(before.filter((content) => content !== "ADA-ACME user note"));
  });

  it("through the tenant view, a record supersedes nothing for an identity with no organization, nor a record that names none", async () => {
    const store = await factory.create();
    const globex = await byContent(store, "ADA-GLOBEX user note");
    const noOrg = await byContent(store, "ADA-NO-ORG user note");
    const link = (ids: string[]) => ({ [MEMORY_SUPERSEDES_METADATA_KEY]: ids });
    // At bbf126990 ada with no org owned ada@globex's note, so this put hid it from globex's recall. A record that names no
    // org is refused first, as a multi-tenant put.
    // T1 FIX2: the org-less view cannot read an acme record back, so visibility refuses it before the supersedes check.
    await expect(
      createTenantScopedMemoryStore(store, { ownerId: "ada" }).put({
        scope: "user",
        ownerId: "ada",
        content: "ADA replaces her globex note",
        tags: [],
        importance: 0.5,
        metadata: link([globex.id])
      })
    ).rejects.toMatchObject({ name: "MemoryScopeError", code: "MEMORY_SCOPE", operation: "put" });
    await expect(
      createTenantScopedMemoryStore(store, { ownerId: "ada" }).put({
        scope: "user",
        ownerId: "ada",
        orgId: "acme",
        content: "ADA replaces her globex note",
        tags: [],
        importance: 0.5,
        metadata: link([globex.id])
      })
    ).rejects.toMatchObject({
      name: "MemoryTenantScopeError",
      message: 'Refusing to write a "user" record outside this tenant: the identity could not read it back.'
    });
    await expect(
      createTenantScopedMemoryStore(store, { ownerId: "ada", orgId: "acme" }).put({
        scope: "user",
        ownerId: "ada",
        orgId: "acme",
        content: "ADA in acme replaces the note that names no org",
        tags: [],
        importance: 0.5,
        metadata: link([noOrg.id])
      })
    ).rejects.toMatchObject({ name: "MemoryTenantScopeError" });
    expect(await contents(store)).toEqual([...CORPUS.map((input) => input.content)].sort());
    // The positive twin: ada in acme supersedes her own acme note.
    const acmeNote = await byContent(store, "ADA-ACME user note");
    const written = await createTenantScopedMemoryStore(store, { ownerId: "ada", orgId: "acme" }).put({
      scope: "user",
      ownerId: "ada",
      orgId: "acme",
      content: "ADA in acme replaces her acme note",
      tags: [],
      importance: 0.5,
      metadata: link([acmeNote.id])
    });
    expect(written.metadata?.[MEMORY_SUPERSEDES_METADATA_KEY]).toEqual([acmeNote.id]);
  });
});

describe.each(factories.filter((factory) => factory.logged))("allTenants: true, the platform administrator's delete across organizations: $name", (factory) => {
  const ADMIN = { userId: "platform-admin@example.com" } as const;

  it("without the flag both tenants are untouched; with it, on the store, ada's notes in acme, globex and no org go, each with an audit entry naming the actor and the count", async () => {
    const store = await factory.create();
    const ada = ["ADA-ACME user note", "ADA-GLOBEX user note", "ADA-NO-ORG user note"];
    const records = await Promise.all(ada.map((content) => byContent(store, content)));
    const before = await contents(store);
    const logged = (await operations(store)).length;
    for (const record of records) {
      await refused(store.delete(record.id, { identity: { ownerId: "ada" }, actor: ADMIN }), /orgId/, `no flag ${record.content}`);
      await refused(store.delete(record.id, { identity: { ownerId: "ada" }, allTenants: false, actor: ADMIN }), /orgId/, `allTenants false ${record.content}`);
    }
    expect(await contents(store)).toEqual(before);
    expect((await operations(store)).length).toBe(logged);

    // The identity is a filter now: bob's note and the shared handbook are not ada's in any organization.
    for (const other of ["BOB-ACME user note", "SHARED handbook"]) {
      const record = await byContent(store, other);
      expect(await store.delete(record.id, { identity: { ownerId: "ada" }, allTenants: true, actor: ADMIN }), other).toBe(false);
    }
    expect((await operations(store)).length).toBe(logged);
    for (const record of records) {
      expect(await store.delete(record.id, { identity: { ownerId: "ada" }, allTenants: true, actor: ADMIN }), record.content).toBe(true);
    }
    expect(await contents(store)).toEqual(before.filter((content) => !ada.includes(content)));
    const audit = (await operations(store)).slice(logged);
    expect(audit.map((entry) => entry.memoryId)).toEqual(records.map((record) => record.id));
    for (const entry of audit) {
      expect(entry).toMatchObject({ kind: "record.delete", actorUserId: ADMIN.userId, metadata: { allTenants: true, deletedCount: 1, identity: { ownerId: "ada" } } });
    }
  });

  it("the filter's orgId narrows: ada in acme across tenants takes her acme note and the one that names no org, never her globex note", async () => {
    const store = await factory.create();
    const [acme, globex, noOrg] = await Promise.all(["ADA-ACME user note", "ADA-GLOBEX user note", "ADA-NO-ORG user note"].map((content) => byContent(store, content)));
    const options: MemoryDeleteOptions = { identity: { ownerId: "ada", orgId: "acme" }, allTenants: true, actor: ADMIN };
    // The filter is an identity that must see the record: ada in acme does not see her globex note.
    expect(await store.delete(globex!.id, options)).toBe(false);
    expect(await store.delete(acme!.id, options)).toBe(true);
    expect(await store.delete(noOrg!.id, options)).toBe(true);
    const left = await contents(store);
    expect(left).toContain("ADA-GLOBEX user note");
    expect(left).not.toContain("ADA-ACME user note");
    expect(left).not.toContain("ADA-NO-ORG user note");
    expect((await operations(store)).filter((entry) => entry.memoryId === acme!.id || entry.memoryId === noOrg!.id)).toHaveLength(2);
    for (const entry of (await operations(store)).filter((op) => op.memoryId === acme!.id || op.memoryId === noOrg!.id)) {
      expect(entry).toMatchObject({ metadata: { allTenants: true, deletedCount: 1, identity: { ownerId: "ada", orgId: "acme" } } });
    }
  });

  it("the flag needs an actor, and true or false: otherwise it is refused and nothing moves", async () => {
    const store = await factory.create();
    const record = await byContent(store, "ADA-GLOBEX user note");
    const before = await contents(store);
    await refused(store.delete(record.id, { identity: { ownerId: "ada" }, allTenants: true }), /actor/, "no actor");
    await refused(store.delete(record.id, { identity: { ownerId: "ada" }, allTenants: true, actor: {} }), /actor/, "empty actor");
    await refused(store.delete(record.id, { allTenants: true }), /actor/, "no identity, no actor");
    await refused(
      store.delete(record.id, { identity: { ownerId: "ada", orgId: "acme" }, allTenants: "yes", actor: ADMIN } as unknown as MemoryDeleteOptions),
      /allTenants/,
      "allTenants: 'yes'"
    );
    expect(await contents(store)).toEqual(before);
  });

  it("without an identity the flag is the administrator's delete of any record, audited", async () => {
    const store = await factory.create();
    const shared = await byContent(store, "SHARED handbook");
    const logged = (await operations(store)).length;
    expect(await store.delete(shared.id, { allTenants: true, actor: { agentId: "retention-job" } })).toBe(true);
    expect((await operations(store)).slice(logged)).toMatchObject([
      { kind: "record.delete", memoryId: shared.id, actorAgentId: "retention-job", metadata: { allTenants: true, deletedCount: 1 } }
    ]);
  });

  it("the flag works only on the store itself: the tenant view refuses it, for an identity with an org or without, and both tenants are untouched", async () => {
    const store = await factory.create();
    const acme = await byContent(store, "ADA-ACME user note");
    const globex = await byContent(store, "ADA-GLOBEX user note");
    const before = await contents(store);
    const logged = (await operations(store)).length;
    for (const identity of [{ ownerId: "ada" }, { ownerId: "ada", orgId: "acme" }, { ownerId: "ada", orgId: "globex" }]) {
      const view = createTenantScopedMemoryStore(store, identity);
      for (const record of [acme, globex]) {
        await refused(
          view.delete(record.id, { allTenants: true, actor: ADMIN } as MemoryDeleteOptions),
          /tenant view/,
          `${JSON.stringify(identity)} ${record.content}`
        );
        await refused(
          view.delete(record.id, { identity: { ownerId: "ada" }, allTenants: true, actor: ADMIN } as MemoryDeleteOptions),
          /tenant view/,
          `${JSON.stringify(identity)} ${record.content} with an identity`
        );
      }
    }
    expect(await contents(store)).toEqual(before);
    expect((await operations(store)).length).toBe(logged);
  });
});

describe("the tenant view reads a delete's options once", () => {
  it("an allTenants getter that answers false to the view's check and true afterwards does not reach the store", async () => {
    const store = (await factories[0]!.create()) as InMemoryMemoryStore;
    const handed: MemoryDeleteOptions[] = [];
    const spy: MemoryStore = {
      put: (input, options) => store.put(input, options),
      search: (query) => store.search(query),
      list: (scope, options) => store.list(scope, options),
      delete: (id, options) => {
        handed.push({ ...options });
        return store.delete(id, options);
      }
    };
    let reads = 0;
    const flipping = {
      actor: { userId: "tenant-code" },
      get allTenants() {
        reads += 1;
        return reads > 1;
      }
    } as MemoryDeleteOptions;
    const view = createTenantScopedMemoryStore(spy, { ownerId: "ada", orgId: "acme" });
    const own = await byContent(store, "ADA-ACME user note");
    expect(await view.delete(own.id, flipping)).toBe(true);
    expect(reads).toBe(1);
    expect(handed).toHaveLength(1);
    expect("allTenants" in handed[0]!).toBe(false);
    const entry = (await operations(store)).find((operation) => operation.memoryId === own.id);
    expect(entry).toMatchObject({ actorUserId: "tenant-code" });
    expect(entry?.metadata).toBeUndefined();
  });

  it("a store reads allTenants once too: a getter that answers false and then true does not drop the organization", async () => {
    const store = await factories[0]!.create();
    const noOrg = await byContent(store, "ADA-NO-ORG user note");
    let reads = 0;
    const flipping = {
      identity: { ownerId: "ada", orgId: "acme" },
      actor: { userId: "platform-admin" },
      get allTenants() {
        reads += 1;
        return reads > 1;
      }
    } as MemoryDeleteOptions;
    expect(await store.delete(noOrg.id, flipping)).toBe(false);
    expect(await contents(store)).toContain("ADA-NO-ORG user note");
  });
});

describe("allTenants: true on a store with no operation log is refused: it could not write the audit entry", () => {
  it("the helpers such a store calls, memoryCallerMayDelete and memoryCallerMayDeleteId, refuse it whatever the record, loading nothing", async () => {
    const { memoryCallerMayDelete, memoryCallerMayDeleteId } = await import("./index.js");
    const record = { ...CORPUS[0]!, id: "mem_ada_acme", createdAt: "", updatedAt: "" } as MemoryRecord;
    const actor = { userId: "platform-admin" };
    let loads = 0;
    const load = async () => {
      loads += 1;
      return [record];
    };
    for (const options of [{ identity: { ownerId: "ada" }, allTenants: true, actor }, { allTenants: true, actor }] as MemoryDeleteOptions[]) {
      expect(() => memoryCallerMayDelete(record, options), JSON.stringify(options)).toThrow(/operation log/);
      expect(() => memoryCallerMayDelete(undefined, options), JSON.stringify(options)).toThrow(/operation log/);
      await expect(memoryCallerMayDeleteId(record.id, options, load), JSON.stringify(options)).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    }
    await expect(memoryCallerMayDeleteId(record.id, as({ ownerId: "ada" }), load, "multi-tenant")).rejects.toThrow(/no orgId/);
    expect(loads).toBe(0);
    // The positive twins: with the org the identity's own record is admitted, after one load; the administrator's call (no
    // identity, single-org) loads nothing, and a multi-tenant store refuses it, loading nothing (ruling on calls with no identity).
    expect(await memoryCallerMayDeleteId(record.id, as({ ownerId: "ada", orgId: "acme" }), load, "multi-tenant")).toBe(true);
    expect(await memoryCallerMayDeleteId(record.id, undefined, load, "single-org")).toBe(true);
    await expect(memoryCallerMayDeleteId(record.id, undefined, load, "multi-tenant")).rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED" });
    expect(loads).toBe(1);
  });

  it("the SQLite backend driver keeps ada's notes in both organizations", async () => {
    const file = path.join(await scratchDir(), "memory.db");
    const store = await seeded(await SqliteVectorMemoryStore.open(file, NO_LEGS));
    const before = await contents(store);
    for (const target of ["ADA-ACME user note", "ADA-GLOBEX user note", "SHARED handbook"]) {
      const record = await byContent(store, target);
      await refused(
        store.delete(record.id, { identity: { ownerId: "ada" }, allTenants: true, actor: { userId: "platform-admin" } }),
        /operation log/,
        target
      );
      await refused(store.delete(record.id, { allTenants: true, actor: { userId: "platform-admin" } }), /operation log/, `${target} no identity`);
    }
    expect(await contents(store)).toEqual(before);
    // A multi-tenant handle refuses the delete with no identity too (ruling on calls with no identity), so it has no
    // administrator's delete; the administrator's is a single-org handle to the same database, unchanged.
    const globex = (await byContent(store, "ADA-GLOBEX user note")).id;
    await expect(store.delete(globex)).rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED" });
    const administrator = await SqliteVectorMemoryStore.open(file, { embedder: null, lexical: null });
    expect(await administrator.delete(globex)).toBe(true);
    expect(await contents(store)).toEqual(before.filter((content) => content !== "ADA-GLOBEX user note"));
  });
});
