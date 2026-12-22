import { linkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  summarizeMemoryDeletionReceipt,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
} from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryOperation,
  type MemoryStore,
} from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

// v3.2 INVARIANT (step 0). Evidence class: deterministic fixtures through public entry points (no model, no network, no secrets).
//
// The invariant: an erase receipt reads verified:true ONLY after a positive scrub check over every entry in the caller's own scope by ids
// (same scope kind, bound ids equal, organization unknown or equal) that names the erased id or holds its text. An entry of a KNOWN
// DIFFERENT organization is not counted. Counting writes nothing and the reason it gives is a fixed value-free constant.
//
// The table is: path x store kind (in-memory, file keyed, file plain) x scenario (which organizations the erased record and its peer hold)
// x residual. The residuals are:
//   deleted-peer  a same-scope same-owner peer record that was PLAIN-DELETED (not live): its op-log entries name the erased id in a metadata
//                 edge sourceId and quote the erased text. The write guard may not write a record that is not live, so counting is the only
//                 defence. Strict: verified:false in every path, no throw, no write.
//   tag-id        a LIVE peer whose tag names the erased id. Strict (an erase does not scrub a tag).
//   tag-text      a LIVE peer whose tag holds the erased text; only where the erased record is live at the call (a record that is not live
//                 has no text left to compare). Strict.
//   live-peer     a LIVE peer whose op-log entries name the id and quote the text. Conditional: verified:true is allowed only when the
//                 peer's entries hold neither the id nor the text afterwards.
//   fact          a LIVE derived conversation fact of the erased turn. Conditional: verified:true is allowed only when the fact is gone.
// Paths: E1 verifiablyDeleteMemory on the administrator's store; E2 delete(redactContent) + redactMemoryOperations(includeLinks) followed by a
// verify; a fresh handle; a crash between delete and redaction then a retry (same handle, fresh handle); a target that is not live (a plain
// delete before the erase); tenant views (E1 and E2 + verify); a file store whose document has a second hard link; a store that cannot
// redact; a declined redaction. Cross-tenant rows: a LIVE org-b record with reused ids does not flip an org-a receipt, and its entries stay
// byte-identical. Positive controls: a clean erase verifies, a live same-scope peer the erase scrubs verifies, summarize reads both.
// Messages are value-free: comparisons are booleans.

const CONTENT = "Ana V32_INVARIANT_CANARY_7 private note";
const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
type Store = InMemoryMemoryStore | FileMemoryStore;
type RecordInput = Parameters<MemoryStore["put"]>[0];
type Kind = "inmemory" | "file-keyed" | "file-plain";
const kinds: readonly Kind[] = ["inmemory", "file-keyed", "file-plain"];
type Tenancy = { tenancy?: "single-org" | "multi-tenant" };

interface Scenario {
  readonly name: string;
  readonly tenancy: Tenancy;
  readonly anaOrg?: string;
  readonly peerOrg?: string;
}
const scenarios: readonly Scenario[] = [
  { name: "org-less pair, default store", tenancy: {} },
  { name: "org-a pair, default store", tenancy: {}, anaOrg: "org-a", peerOrg: "org-a" },
  {
    name: "org-a pair, multi-tenant store",
    tenancy: { tenancy: "multi-tenant" },
    anaOrg: "org-a",
    peerOrg: "org-a",
  },
  { name: "org-a erased, org-less peer, default store", tenancy: {}, anaOrg: "org-a" },
];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Opened {
  readonly kind: Kind;
  readonly store: Store;
  readonly file?: string;
  /** A new handle on the same storage (file stores) or, for the in-memory store, a new store object holding the old one's state. */
  fresh(options?: Tenancy): Promise<Store>;
  /** The operation log as stored (read back through a fresh handle on a file). */
  log(): Promise<MemoryOperation[]>;
}

async function open(kind: Kind, tenancy: Tenancy = {}): Promise<Opened> {
  if (kind === "inmemory") {
    const store = new InMemoryMemoryStore(tenancy);
    const fresh = async (options: Tenancy = tenancy) => {
      const next = new InMemoryMemoryStore(options);
      await next.importPortableState({
        records: await store.list(undefined, { allTenants: true }),
        blocks: await store.listBlocks(),
        links: await store.listLinks(),
        operations: await store.listOperations(),
      });
      return next;
    };
    return { kind, store, fresh, log: () => store.listOperations() };
  }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v32-inv-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const handle = (options: Tenancy = tenancy) =>
    new FileMemoryStore(
      file,
      kind === "file-plain" ? { ...options, encryption: false as const } : { ...options },
    );
  return {
    kind,
    store: handle(),
    file,
    fresh: async (options) => handle(options),
    log: () => handle().listOperations(),
  };
}

/** A raw store used by an administrator: it lists and deletes across tenants. */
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

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const liveJson = async (store: Store, id: string): Promise<string> =>
  JSON.stringify(
    (await store.list(undefined, { allTenants: true })).filter((record) => record.id === id),
  );
const user = (
  org: string | undefined,
  content: string,
  metadata?: Record<string, unknown>,
  tags: string[] = [],
): RecordInput =>
  ({
    ...(org === undefined ? {} : { orgId: org }),
    ownerId: owner,
    scope: "user" as const,
    content,
    tags,
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as RecordInput;
/** A peer's metadata that names the erased id in an edge sourceId and quotes the erased text. */
const residualMetadata = (id: string) => ({
  edge: { sourceId: id, kind: "supports" },
  quote: { memoryId: id, field: "content", text: CONTENT },
});

const binding = { agentId: "agent-a", sessionId: "session-a" };
const source = (turnId: string) => ({
  version: "omega-conversation-raw/v1",
  conversationId: "conv-1",
  sessionId: binding.sessionId,
  turnIndex: 0,
  turnId,
  speaker: "ana",
  role: "user",
  coordinateSystem: "stored-record",
  originalSpan: { start: 0, end: 30 },
  participants: [{ id: "ana", name: "Ana" }],
});
const turnOf = (org: string | undefined): RecordInput =>
  ({
    ...(org === undefined ? {} : { orgId: org }),
    ...binding,
    scope: "session" as const,
    kind: "episodic" as const,
    content: CONTENT,
    tags: ["conversation"],
    importance: 0.3,
    metadata: { source: source("t1") },
  }) as RecordInput;
const factOf = (org: string | undefined, turnId: string): RecordInput =>
  ({
    ...(org === undefined ? {} : { orgId: org }),
    ...binding,
    scope: "session" as const,
    kind: "semantic" as const,
    content: "Ana shared a contact detail",
    tags: ["conversation", "conversation-fact"],
    importance: 0.5,
    metadata: {
      source: source("t1"),
      fact: {
        version: "omega-conversation-fact/v1",
        canonicalKey: JSON.stringify(["omega-conversation-fact/v1", "ana", "shared", "V32_obj"]),
        subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
        subject: "Ana",
        relation: "shared",
        object: "V32_obj",
        assertionStatus: "asserted",
        negated: false,
        event: false,
        sourceRecordIds: [turnId],
        sourceTurnIds: ["t1"],
        sourceSpans: [{ recordId: turnId, turnId: "t1", start: 0, end: 10, quote: "Ana shared" }],
        participants: [{ id: "ana", name: "Ana" }],
      },
    },
  }) as RecordInput;

type Residual = "deleted-peer" | "tag-id" | "tag-text" | "live-peer" | "fact";
const residuals: readonly Residual[] = ["deleted-peer", "tag-id", "tag-text", "live-peer", "fact"];
const strict = (residual: Residual): boolean =>
  residual === "deleted-peer" || residual === "tag-id" || residual === "tag-text";

interface Planted {
  readonly ana: MemoryRecord;
  readonly peer?: MemoryRecord;
  readonly markers: readonly string[];
}

/** Plants the erased record and one residual peer of org `peerOrg` through the handle `opened.store`. */
async function plant(
  opened: Opened,
  anaOrg: string | undefined,
  peerOrg: string | undefined,
  residual: Residual,
): Promise<Planted> {
  const { store } = opened;
  if (residual === "fact") {
    const ana = await store.put(turnOf(anaOrg)),
      peer = await store.put(factOf(peerOrg, ana.id));
    expect(await liveJson(store, peer.id), "fixture: the fact is live").toContain(peer.id);
    return { ana, peer, markers: [peer.id] };
  }
  const ana = await store.put(user(anaOrg, CONTENT));
  if (residual === "tag-id" || residual === "tag-text") {
    const peer = await store.put(
      user(peerOrg, "Bo tags a reference", undefined, [
        residual === "tag-id" ? `ref-${ana.id}` : CONTENT,
      ]),
    );
    expect(await liveJson(store, peer.id), "fixture: the tag peer is live").toContain(peer.id);
    return { ana, peer, markers: [peer.id] };
  }
  const peer = await store.put(user(peerOrg, "Bo quotes and names Ana", residualMetadata(ana.id)));
  if (residual === "live-peer")
    await store.update(peer.id, { metadata: { plain: true } }, { ...admin }); // the live body is clean: the id and the text sit in the entries
  else
    expect(await store.delete(peer.id, { ...admin }), "fixture: the plain delete of the peer").toBe(
      true,
    ); // no redaction: its entries keep the id and the text
  const held = entriesOf(await opened.log(), peer.id);
  expect(
    held.includes(ana.id) && held.includes(CONTENT),
    "fixture: the peer's entries name the erased id and hold the erased text",
  ).toBe(true);
  expect(
    (await liveJson(store, peer.id)) === "[]",
    "fixture: the peer is live only for the live-peer residual",
  ).toBe(residual === "deleted-peer");
  return { ana, peer, markers: [peer.id] };
}

interface Run {
  /** The operation log of the handle the erase runs on. */
  readonly logOf: () => Promise<MemoryOperation[]>;
  /** The handle the erase runs on, for live reads. */
  readonly on: Store;
  readonly run: () => Promise<MemoryDeletionReceipt>;
}
interface Ctx {
  readonly opened: Opened;
  readonly ana: MemoryRecord;
  readonly anaOrg: string | undefined;
}
interface PathDef {
  readonly id: string;
  /** The erased record is live when the erase is called. */
  readonly liveTarget: boolean;
  prep(ctx: Ctx): Promise<Run>;
}

const identityOf = (ctx: Ctx, session: boolean) => ({
  ...(ctx.anaOrg === undefined ? {} : { orgId: ctx.anaOrg }),
  ...(session ? binding : { ownerId: owner }),
});
const sessionBound = (ctx: Ctx): boolean => ctx.ana.scope === "session";

const e1 = (ctx: Ctx, on: Store, logOf: () => Promise<MemoryOperation[]>): Run => ({
  on,
  logOf,
  run: () => verifiablyDeleteMemory(administrator(on), ctx.ana.id, FAST),
});
const paths: readonly PathDef[] = [
  {
    id: "E1 verifiablyDeleteMemory (administrator)",
    liveTarget: true,
    prep: async (ctx) => e1(ctx, ctx.opened.store, ctx.opened.log),
  },
  {
    id: "E2 delete+redactMemoryOperations then a verify",
    liveTarget: false,
    prep: async (ctx) => ({
      on: ctx.opened.store,
      logOf: ctx.opened.log,
      run: async () => {
        expect(
          await ctx.opened.store.delete(ctx.ana.id, { redactContent: true, ...admin }),
          "fixture: the E2 delete",
        ).toBe(true);
        await ctx.opened.store.redactMemoryOperations(ctx.ana.id, { includeLinks: true });
        return verifiablyDeleteMemory(administrator(ctx.opened.store), ctx.ana.id, FAST);
      },
    }),
  },
  {
    id: "E1 on a fresh handle (the erased record live)",
    liveTarget: true,
    prep: async (ctx) => {
      const next = await ctx.opened.fresh();
      return e1(
        ctx,
        next,
        ctx.opened.kind === "inmemory" ? () => next.listOperations() : ctx.opened.log,
      );
    },
  },
  {
    id: "crash after the delete, retry E1 on the same handle",
    liveTarget: false,
    prep: async (ctx) => {
      expect(
        await ctx.opened.store.delete(ctx.ana.id, { redactContent: true, ...admin }),
        "fixture: the delete before the crash",
      ).toBe(true);
      return e1(ctx, ctx.opened.store, ctx.opened.log);
    },
  },
  {
    id: "crash after the delete, retry E1 on a fresh handle",
    liveTarget: false,
    prep: async (ctx) => {
      expect(
        await ctx.opened.store.delete(ctx.ana.id, { redactContent: true, ...admin }),
        "fixture: the delete before the crash",
      ).toBe(true);
      const next = await ctx.opened.fresh();
      expect(
        await liveJson(next, ctx.ana.id),
        "fixture: the erased record is not live on the fresh handle",
      ).toBe("[]");
      return e1(
        ctx,
        next,
        ctx.opened.kind === "inmemory" ? () => next.listOperations() : ctx.opened.log,
      );
    },
  },
  {
    id: "E1 on a target that is not live (plain delete first)",
    liveTarget: false,
    prep: async (ctx) => {
      expect(
        await ctx.opened.store.delete(ctx.ana.id, { ...admin }),
        "fixture: the plain delete",
      ).toBe(true);
      return e1(ctx, ctx.opened.store, ctx.opened.log);
    },
  },
  {
    id: "E1 through a tenant view",
    liveTarget: true,
    prep: async (ctx) => {
      const view = createTenantScopedMemoryStore(
        ctx.opened.store,
        identityOf(ctx, sessionBound(ctx)),
      );
      return {
        on: ctx.opened.store,
        logOf: ctx.opened.log,
        run: () => verifiablyDeleteMemory(view, ctx.ana.id, FAST),
      };
    },
  },
  {
    id: "E2 through a tenant view then a verify",
    liveTarget: false,
    prep: async (ctx) => {
      const view = createTenantScopedMemoryStore(
        ctx.opened.store,
        identityOf(ctx, sessionBound(ctx)),
      );
      return {
        on: ctx.opened.store,
        logOf: ctx.opened.log,
        run: async () => {
          expect(
            await view.delete(ctx.ana.id, { redactContent: true }),
            "fixture: the view's delete",
          ).toBe(true);
          await (view as unknown as Store).redactMemoryOperations(ctx.ana.id, {
            includeLinks: true,
          });
          return verifiablyDeleteMemory(view, ctx.ana.id, FAST);
        },
      };
    },
  },
];

/** Runs `run`, reporting a throw by its class name only (a message may carry ids). */
async function receiptOf(
  run: () => Promise<MemoryDeletionReceipt>,
  what: string,
): Promise<MemoryDeletionReceipt> {
  try {
    return await run();
  } catch (error) {
    throw new Error(
      `${what}: the erase threw ${error instanceof Error ? error.name : typeof error}`,
    );
  }
}

/**
 * Whether `value` (an entry's JSON) holds `id` or `text`. A nested `{ memoryId: id, metadata: { redacted: true } }` is the stub a scrub leaves for a
 * reference it removed (it carries no payload and the verify does not count it), so it is not a hold of the id.
 */
function holdsErasedValue(value: unknown, id: string, text: string): boolean {
  if (typeof value === "string") return value.includes(id) || value.includes(text);
  if (value === null || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  const stub =
    item.memoryId === id &&
    Object.keys(item).every(
      (key) =>
        key === "memoryId" ||
        (key === "metadata" && JSON.stringify(item[key]) === '{"redacted":true}'),
    );
  return Object.entries(item).some(
    ([key, child]) =>
      key.includes(id) || (!(stub && key === "memoryId") && holdsErasedValue(child, id, text)),
  );
}
const entriesHold = (log: readonly MemoryOperation[], memoryId: string, id: string): boolean =>
  log.filter((op) => op.memoryId === memoryId).some((op) => holdsErasedValue(op, id, CONTENT));

/** A failing receipt is observable (a residual flag or a reason) and its JSON names no peer, no text and no organization of the peer. */
function expectFailClosed(
  receipt: MemoryDeletionReceipt,
  what: string,
  peerMarkers: readonly string[],
): void {
  expect
    .soft(receipt.verified, `${what}: the receipt reads verified:true over an unscrubbed residual`)
    .toBe(false);
  if (receipt.verified === false)
    expect
      .soft(
        receipt.auditContentResidual === true ||
          typeof receipt.auditVerificationReason === "string" ||
          receipt.physicalResidual === true,
        `${what}: a failing receipt names neither a residual flag nor a reason`,
      )
      .toBe(true);
  const json = JSON.stringify(receipt);
  for (const marker of [CONTENT, ...peerMarkers])
    expect
      .soft(json.includes(marker), `${what}: the receipt carries a value of the residual`)
      .toBe(false);
  expect
    .soft(/org-b/.test(json), `${what}: the receipt carries another tenant's organization`)
    .toBe(false);
}

describe.each(kinds)(
  "%s store: no erase receipt reads verified:true over an unscrubbed residual (v3.2 invariant)",
  (kind) => {
    for (const scenario of scenarios) {
      for (const residual of residuals) {
        for (const entry of paths) {
          if (residual === "tag-text" && !entry.liveTarget) continue; // a record that is not live has no text left to compare
          if (residual === "fact" && entry.id.includes("tenant view")) continue; // a view reads facts through the session identity: not part of this table
          it(`[${scenario.name}] residual ${residual}, ${entry.id}`, async () => {
            const opened = await open(kind, scenario.tenancy);
            const { ana, peer, markers } = await plant(
              opened,
              scenario.anaOrg,
              scenario.peerOrg,
              residual,
            );
            const run = await entry.prep({ opened, ana, anaOrg: scenario.anaOrg });
            const before = peer === undefined ? "" : entriesOf(await run.logOf(), peer.id),
              bodyBefore = peer === undefined ? "" : await liveJson(run.on, peer.id);
            const receipt = await receiptOf(
              run.run,
              `${scenario.name} / ${residual} / ${entry.id}`,
            );
            const log = await run.logOf(),
              peerEntries = peer === undefined ? "" : entriesOf(log, peer.id);
            if (strict(residual)) {
              expectFailClosed(receipt, `${scenario.name} / ${residual} / ${entry.id}`, markers);
              if (peer !== undefined) {
                expect
                  .soft(
                    peerEntries === before,
                    "the erase wrote the peer's entries, which it may not place",
                  )
                  .toBe(true);
                expect
                  .soft(
                    (await liveJson(run.on, peer.id)) === bodyBefore,
                    "the erase changed the peer's live record",
                  )
                  .toBe(true);
              }
              return;
            }
            // live-peer and fact: a receipt may read verified:true only when the residual is gone.
            if (!receipt.verified) return;
            if (residual === "live-peer") {
              expect
                .soft(
                  entriesHold(log, peer!.id, ana.id),
                  "verified:true while the live peer's entries still name the erased id or hold its text",
                )
                .toBe(false);
            } else {
              expect
                .soft(
                  await liveJson(run.on, peer!.id),
                  "verified:true while a live derived fact of the erased turn is still there",
                )
                .toBe("[]");
            }
          });
        }
      }
    }

    // Declined or impossible redaction, and a hard-linked document: the receipt is not verified, and nothing throws.
    describe("refusal receipts", () => {
      for (const scenario of scenarios.slice(0, 2)) {
        it(`[${scenario.name}] a declined redaction (redactAuditContent:false) is not verified and reports the residual`, async () => {
          const opened = await open(kind, scenario.tenancy);
          const ana = await opened.store.put(user(scenario.anaOrg, CONTENT));
          const receipt = await receiptOf(
            () =>
              verifiablyDeleteMemory(administrator(opened.store), ana.id, {
                ...FAST,
                redactAuditContent: false,
              }),
            "declined redaction",
          );
          expect.soft(receipt.verified, "a declined redaction reads verified:true").toBe(false);
          expect
            .soft(receipt.auditContentResidual, "a declined redaction does not report the residual")
            .toBe(true);
        });

        it(`[${scenario.name}] a store that cannot redact its operation log is not verified and reports the residual`, async () => {
          const opened = await open(kind, scenario.tenancy);
          const ana = await opened.store.put(user(scenario.anaOrg, CONTENT));
          const noRedaction = new Proxy(administrator(opened.store), {
            get: (inner, key) =>
              key === "redactMemoryOperations" ? undefined : Reflect.get(inner, key),
          });
          const receipt = await receiptOf(
            () => verifiablyDeleteMemory(noRedaction, ana.id, FAST),
            "no redaction",
          );
          expect
            .soft(receipt.verified, "a store that cannot redact reads verified:true")
            .toBe(false);
          expect
            .soft(
              receipt.auditContentResidual,
              "a store that cannot redact does not report the residual",
            )
            .toBe(true);
        });
      }

      if (kind !== "inmemory") {
        it("a store document with a second hard link: the receipt is not verified, reports a physical residual and names no peer", async () => {
          const opened = await open(kind);
          const { ana, markers } = await plant(opened, undefined, undefined, "deleted-peer");
          linkSync(opened.file!, `${opened.file!}.alias`);
          const receipt = await receiptOf(
            () => verifiablyDeleteMemory(administrator(opened.store), ana.id, FAST),
            "hard link",
          );
          expectFailClosed(receipt, "hard-linked document", markers);
          expect
            .soft(
              receipt.physicalResidual,
              "a hard-linked document does not report the physical residual",
            )
            .toBe(true);
          expect
            .soft(
              summarizeMemoryDeletionReceipt(receipt).includes("VERIFY FAILED"),
              "the summary reads verified",
            )
            .toBe(true);
        });
      }
    });

    // Cross-tenant rows: a LIVE org-b record with reused ids (the same owner and scope, an entry that names the erased id and quotes its text, or a
    // tag that names it) does not flip an org-a receipt, and its entries and body are byte-identical after the erase.
    describe("cross-tenant rows", () => {
      const crossPaths = paths.filter((entry) =>
        [
          "E1 verifiablyDeleteMemory (administrator)",
          "E1 on a fresh handle (the erased record live)",
          "E1 through a tenant view",
          "E2 delete+redactMemoryOperations then a verify",
          "crash after the delete, retry E1 on the same handle",
        ].includes(entry.id),
      );
      for (const variant of ["entry", "tag"] as const) {
        for (const entry of crossPaths) {
          it(`a live org-b ${variant} with reused ids does not flip an org-a receipt, ${entry.id}`, async () => {
            const opened = await open(kind);
            const ana = await opened.store.put(user("org-a", CONTENT));
            const peer = await opened.store.put(
              variant === "entry"
                ? user("org-b", "Bo quotes and names Ana", residualMetadata(ana.id))
                : user("org-b", "Bo tags a reference", undefined, [`ref-${ana.id}`]),
            );
            if (variant === "entry")
              await opened.store.update(peer.id, { metadata: { plain: true } }, { ...admin });
            expect(
              await liveJson(opened.store, peer.id),
              "fixture: the org-b record is live and holds its org",
            ).toContain("org-b");
            const run = await entry.prep({ opened, ana, anaOrg: "org-a" });
            const entriesBefore = entriesOf(await run.logOf(), peer.id),
              bodyBefore = await liveJson(run.on, peer.id);
            const receipt = await receiptOf(run.run, `org-b ${variant} / ${entry.id}`);
            expect
              .soft(receipt.verified, "another organization's live record flipped the receipt")
              .toBe(true);
            if (entry.liveTarget)
              expect.soft(receipt.found, "the erased record was not found").toBe(true);
            expect
              .soft(
                entriesOf(await run.logOf(), peer.id) === entriesBefore,
                "the erase wrote another organization's entries",
              )
              .toBe(true);
            expect
              .soft(
                (await liveJson(run.on, peer.id)) === bodyBefore,
                "the erase changed another organization's live record",
              )
              .toBe(true);
            if (variant === "entry")
              expect
                .soft(
                  entriesBefore.includes(ana.id) && entriesBefore.includes(CONTENT),
                  "fixture: the org-b entries keep the id and the text",
                )
                .toBe(true);
          });
        }
      }
    });

    // Positive controls: a clean erase verifies, a live same-scope peer the erase scrubs verifies, summarize reads verified.
    describe("positive controls", () => {
      it("a clean erase verifies with no residual, and summarize reads verified", async () => {
        const opened = await open(kind);
        const ana = await opened.store.put(user(undefined, CONTENT));
        const receipt = await receiptOf(
          () => verifiablyDeleteMemory(administrator(opened.store), ana.id, FAST),
          "clean erase",
        );
        expect(receipt, "a clean erase did not verify").toMatchObject({
          found: true,
          deleted: true,
          verified: true,
          auditContentResidual: false,
          physicalResidual: false,
        });
        const line = summarizeMemoryDeletionReceipt(receipt);
        expect(
          line.includes("verified ✓") && !line.includes("VERIFY FAILED"),
          "summarize does not read verified",
        ).toBe(true);
      });

      for (const [label, anaOrg, peerOrg, tenancy] of [
        ["single-org store, no organization anywhere", undefined, undefined, {}],
        ["org-a pair, default store", "org-a", "org-a", {}],
        ["org-a pair, multi-tenant store", "org-a", "org-a", { tenancy: "multi-tenant" as const }],
      ] as const) {
        it(`[${label}] a live same-scope peer whose entries quote and name the erased record is scrubbed, and the receipt verifies`, async () => {
          const opened = await open(kind, tenancy);
          const { ana, peer } = await plant(opened, anaOrg, peerOrg, "live-peer");
          const receipt = await receiptOf(
            () => verifiablyDeleteMemory(administrator(opened.store), ana.id, FAST),
            "scrubbed peer",
          );
          expect
            .soft(
              entriesHold(await opened.log(), peer!.id, ana.id),
              "the erase left the id or the text in a live same-scope peer's entries",
            )
            .toBe(false);
          expect
            .soft(receipt, "the erase did not verify after the scrub")
            .toMatchObject({ found: true, verified: true, auditContentResidual: false });
        });
      }

      it("E2 then a verify on a clean store: found:false and verified:true (the erased place is held)", async () => {
        const opened = await open(kind);
        const ana = await opened.store.put(user(undefined, CONTENT));
        expect(
          await opened.store.delete(ana.id, { redactContent: true, ...admin }),
          "fixture: the E2 delete",
        ).toBe(true);
        await opened.store.redactMemoryOperations(ana.id, { includeLinks: true });
        const receipt = await receiptOf(
          () => verifiablyDeleteMemory(administrator(opened.store), ana.id, FAST),
          "verify after E2",
        );
        expect(receipt, "a verify after a complete E2 did not read verified").toMatchObject({
          verified: true,
          auditContentResidual: false,
        });
      });

      it("summarize reads a failing receipt as VERIFY FAILED", async () => {
        const opened = await open(kind);
        const { ana } = await plant(opened, undefined, undefined, "deleted-peer");
        const receipt = await receiptOf(
          () => verifiablyDeleteMemory(administrator(opened.store), ana.id, FAST),
          "failing receipt",
        );
        expect(receipt.verified, "fixture: the receipt is not verified").toBe(false);
        const line = summarizeMemoryDeletionReceipt(receipt);
        expect(
          line.includes("VERIFY FAILED") && !line.includes("verified ✓"),
          "summarize does not read a failing receipt as failed",
        ).toBe(true);
        expect(line.includes(CONTENT), "the summary carries the erased text").toBe(false);
      });
    });
  },
);
