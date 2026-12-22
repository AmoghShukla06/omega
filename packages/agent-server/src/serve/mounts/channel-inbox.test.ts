import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioDevStore } from "@omega/studio";
import type { StudioRunView } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { ChannelInbox, replyPreviewKey, replyProgressKey } from "./channel-inbox.js";
import { createSlackChannelMount } from "./channels-slack.js";
import { createGmailChannelMount } from "./channels-gmail.js";
import { createTeamsChannelMount } from "./channels-teams.js";

const outputMaxBytes = 1024 * 1024; // Documented persisted-output limit, measured as UTF-8 bytes.
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const secret = () => randomBytes(32).toString("hex");
async function database() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-channel-inbox-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location });
  cleanups.push(() => store.close());
  return { store, location };
}
const input = (eventId = "event-one") => ({ channel: "slack" as const, installation: "installation-one", eventId,
  threadKey: "thread-key", payload: { text: "question" }, aliases: ["message-one"] });

describe("channel inbox", () => {
  it("commits a fixed notice only for an admission that started no run, and never over a run's output", async () => {
    const { store } = await database(), inbox = new ChannelInbox({ store });
    const item = inbox.admit(input());
    expect(inbox.recordNotice(item, "Waiting for the approval above.")).toBe("Waiting for the approval above.");
    expect(inbox.get(item)?.output).toBe("Waiting for the approval above.");
    const other = inbox.admit({ ...input("other-event"), aliases: ["message-two"] });
    inbox.recordRunAttempt(other, "thread-1");
    expect(() => inbox.recordNotice(other, "notice")).toThrow("Channel inbox notice refused");
  });

  it("admits durably, deduplicates identities and aliases, and remembers delivery across reopen", async () => {
    const { store, location } = await database(), inbox = new ChannelInbox({ store });
    const item = inbox.admit(input());
    expect(item.state).toBe("admitted");
    expect(inbox.admit(input()).eventId).toBe(item.eventId);
    expect(inbox.admit(input("mention-event")).eventId).toBe(item.eventId);
    inbox.recordRun(item, "run-one", "studio-thread");
    expect(inbox.pending("slack", "installation-one")).toMatchObject([{ runId: "run-one", threadId: "studio-thread" }]);
    inbox.deliver(item);
    store.close();
    const reopened = await StudioDevStore.open({ location }); cleanups.push(() => reopened.close());
    const next = new ChannelInbox({ store: reopened });
    expect(next.pending("slack", "installation-one")).toEqual([]);
    expect(next.admit(input()).state).toBe("delivered");
    expect(next.admit({ ...input(), installation: "other-installation" }).state).toBe("admitted");
    expect(next.admit({ ...input(), channel: "teams" }).state).toBe("admitted");
  });

  it("a crash between admission and delivery leaves the payload available for re-drive", async () => {
    const { store, location } = await database();
    new ChannelInbox({ store }).admit(input()); store.close();
    const reopened = await StudioDevStore.open({ location }); cleanups.push(() => reopened.close());
    expect(new ChannelInbox({ store: reopened }).pending("slack", "installation-one"))
      .toMatchObject([{ state: "admitted", threadKey: "thread-key", payload: { text: "question" } }]);
  });

  it("prunes the oldest delivered items by age and capacity but never evicts pending work", async () => {
    const { store } = await database(); let now = 0;
    const inbox = new ChannelInbox({ store, now: () => now, maxItems: 3, retentionMs: 100 });
    const pending = inbox.admit({ ...input("pending"), aliases: [] });
    const old = inbox.admit({ ...input("old"), aliases: [] }); inbox.deliver(old);
    now = 10;
    const recent = inbox.admit({ ...input("recent"), aliases: [] }); inbox.deliver(recent);
    inbox.admit({ ...input("new"), aliases: [] });
    expect(inbox.admit({ ...input("recent"), aliases: [] }).state).toBe("delivered");
    expect(inbox.pending("slack", "installation-one").map(item => item.eventId)).toEqual(["pending", "new"]);
    now = 200; inbox.prune();
    expect(inbox.admit({ ...input("recent"), aliases: [] }).state).toBe("admitted");
    expect(() => inbox.admit({ ...input("overflow"), aliases: [] })).toThrow();
    expect(inbox.pending("slack", "installation-one")).toContainEqual(pending);
  });

  // review #3095 (P2): a provider batch is admitted all-or-nothing, so a retry after a refused batch never depends
  // on remembering an already-delivered prefix that capacity pruning may have forgotten.
  it("admits a batch all-or-nothing against capacity, deduplicating existing and repeated identities", async () => {
    const { store } = await database();
    const inbox = new ChannelInbox({ store, maxItems: 2 });
    const first = inbox.admit({ ...input("pending"), aliases: [] });
    expect(() => inbox.admitAll([{ ...input("a"), aliases: [] }, { ...input("b"), aliases: [] }])).toThrow("Channel inbox full");
    expect(inbox.pending("slack", "installation-one").map(item => item.eventId)).toEqual(["pending"]);
    expect(new ChannelInbox({ store }).pending("slack", "installation-one").map(item => item.eventId)).toEqual(["pending"]);
    const admitted = inbox.admitAll([{ ...input("pending"), aliases: [] }, { ...input("a"), aliases: [] }, { ...input("a"), aliases: [] }]);
    expect(admitted.map(item => item.eventId)).toEqual(["pending", "a", "a"]);
    expect(admitted[0]).toEqual(first);
    expect(inbox.pending("slack", "installation-one").map(item => item.eventId)).toEqual(["pending", "a"]);
  });

  // review #3505 (P1) / #3506 (P2): a repeat in the batch is never evicted to make room for the batch's new entries,
  // and a failed batch restores whatever capacity eviction removed.
  it("keeps a batch's evictable repeat, evicts another delivered record, and restores it if the batch write fails", async () => {
    const { store } = await database(); let now = 0;
    const inbox = new ChannelInbox({ store, now: () => now, maxItems: 3 });
    const repeat = inbox.admit({ ...input("repeat"), aliases: [] }); inbox.deliver(repeat);
    now = 1; const other = inbox.admit({ ...input("other"), aliases: [] }); inbox.deliver(other);
    now = 2; inbox.admit({ ...input("pending"), aliases: [] });
    const write = store.sqlite.prepare.bind(store.sqlite);
    const failing = vi.spyOn(store.sqlite, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("INSERT INTO serve_channel_inbox ")) throw new Error("fixture store write failed");
      return write(sql);
    });
    expect(() => inbox.admitAll([{ ...input("repeat"), aliases: [] }, { ...input("fresh"), aliases: [] }])).toThrow("fixture store write failed");
    failing.mockRestore();
    expect(inbox.admit({ ...input("other"), aliases: [] }).state).toBe("delivered");
    // A reopened inbox shares the fixture clock: with the real clock its load-time prune would drop this delivered
    // record (updatedAt near 0) as past retention, which is not what this test measures.
    expect(new ChannelInbox({ store, now: () => now }).admit({ ...input("other"), aliases: [] }).state).toBe("delivered");
    now = 3;
    const admitted = inbox.admitAll([{ ...input("repeat"), aliases: [] }, { ...input("fresh"), aliases: [] }]);
    expect(admitted.map(item => [item.eventId, item.state])).toEqual([["repeat", "delivered"], ["fresh", "admitted"]]);
    expect(admitted[0]!.createdAt).toBe(repeat.createdAt);
    expect(inbox.pending("slack", "installation-one").map(item => item.eventId)).toEqual(["pending", "fresh"]);
    expect(inbox.admitAll([{ ...input("fresh"), aliases: [] }])[0]!.createdAt).toBe(admitted[1]!.createdAt);
  });

  // review #3646 (P1): SQLite can roll the whole transaction back itself (SQLITE_FULL), destroying the savepoint.
  // The original error still surfaces, and memory still matches the store: nothing new, nothing evicted.
  it("keeps memory equal to the store when SQLite has already rolled the batch back", async () => {
    const { store } = await database(); let now = 0;
    const inbox = new ChannelInbox({ store, now: () => now, maxItems: 2 });
    const old = inbox.admit({ ...input("old"), aliases: [] }); inbox.deliver(old);
    now = 1; inbox.admit({ ...input("pending"), aliases: [] });
    const write = store.sqlite.prepare.bind(store.sqlite);
    const staged: number[] = [];
    const full = vi.spyOn(store.sqlite, "prepare").mockImplementation((sql: string) => {
      if (!sql.startsWith("INSERT INTO serve_channel_inbox ")) return write(sql);
      return { run: () => {
        // The batch's eviction was staged durably on this connection before the failing insert (review #3666).
        staged.push((write("SELECT count(*) AS n FROM serve_channel_inbox WHERE event_id = ?").get("old") as { n: number }).n);
        store.sqlite.exec("ROLLBACK");
        throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
      } } as unknown as ReturnType<typeof write>;
    });
    expect(() => inbox.admitAll([{ ...input("fresh"), aliases: [] }])).toThrow("database or disk is full");
    full.mockRestore();
    expect(staged).toEqual([0]);
    expect(inbox.admit({ ...input("old"), aliases: [] }).state).toBe("delivered");
    // A reopened inbox shares the fixture clock: with the real clock its load-time prune would drop this delivered
    // record (updatedAt near 0) as past retention, which is not what this test measures.
    expect(new ChannelInbox({ store, now: () => now }).admit({ ...input("old"), aliases: [] }).state).toBe("delivered");
    expect(inbox.pending("slack", "installation-one").map(item => item.eventId)).toEqual(["pending"]);
  });

  // review #3666 (P2): when cleanup cannot be confirmed (the inbox-owned transaction is still open), the inbox stops
  // admitting on that connection instead of updating memory ahead of a durable commit; the original error surfaces.
  it("stops admitting when it cannot confirm a failed batch's transaction was rolled back", async () => {
    const { store } = await database();
    const inbox = new ChannelInbox({ store });
    const write = store.sqlite.prepare.bind(store.sqlite), exec = store.sqlite.exec.bind(store.sqlite);
    const insert = vi.spyOn(store.sqlite, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("INSERT INTO serve_channel_inbox ")) throw new Error("fixture insert failed");
      return write(sql);
    });
    const busy = vi.spyOn(store.sqlite, "exec").mockImplementation((sql: string) => {
      if (sql.startsWith("ROLLBACK")) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      return exec(sql);
    });
    expect(() => inbox.admitAll([{ ...input("a"), aliases: [] }])).toThrow("fixture insert failed");
    insert.mockRestore(); busy.mockRestore();
    expect(() => inbox.admitAll([{ ...input("b"), aliases: [] }])).toThrow("Channel inbox unavailable");
    expect(() => inbox.admit({ ...input("c"), aliases: [] })).toThrow("Channel inbox unavailable");
    exec("ROLLBACK");
    expect(new ChannelInbox({ store }).pending("slack", "installation-one")).toEqual([]);
  });

  // review #3719: a nested RELEASE inside a caller's transaction is not a durable commit, so a known outer transaction
  // refuses the batch; and with unknown transaction state, an unconfirmed cleanup fails closed.
  it("refuses a batch inside a caller transaction and fails closed when transaction state is unknown", async () => {
    const { store, location } = await database();
    const inbox = new ChannelInbox({ store });
    store.sqlite.exec("BEGIN");
    expect(() => inbox.admitAll([{ ...input("inside"), aliases: [] }])).toThrow("Channel inbox unavailable");
    store.sqlite.exec("ROLLBACK");
    expect(inbox.pending("slack", "installation-one")).toEqual([]);
    // Unknown transaction state (review #3805): a delegating adapter without isTransaction (the native accessor is an own,
    // non-configurable property and cannot be spied), with real SQL on the same connection underneath.
    const real = store.sqlite;
    const adapter = { exec: vi.fn((sql: string) => real.exec(sql)), prepare: vi.fn((sql: string) => real.prepare(sql)) };
    const unknownStore = { sqlite: adapter } as unknown as StudioDevStore;
    const unknown = new ChannelInbox({ store: unknownStore });
    adapter.prepare.mockImplementation((sql: string) => {
      if (sql.startsWith("INSERT INTO serve_channel_inbox ")) throw new Error("fixture insert failed");
      return real.prepare(sql);
    });
    adapter.exec.mockImplementation((sql: string) => {
      if (sql.startsWith("ROLLBACK")) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      return real.exec(sql);
    });
    expect(() => unknown.admitAll([{ ...input("a"), aliases: [] }])).toThrow("fixture insert failed");
    // The batch opened its own top-level transaction, so its single full rollback is the right cleanup (review #3775).
    expect(adapter.exec.mock.calls.map(([sql]) => sql).filter((sql) => sql.startsWith("BEGIN") || sql.startsWith("ROLLBACK"))).toEqual(["BEGIN IMMEDIATE", "ROLLBACK"]);
    // Close the transaction the failed rollback left open, then the quarantined inbox refuses WITHOUT any SQL (review #3862):
    // the refusal is the quarantine, not a nested BEGIN failing.
    real.exec("ROLLBACK");
    adapter.exec.mockClear(); adapter.prepare.mockClear();
    expect(() => unknown.admitAll([{ ...input("b"), aliases: [] }])).toThrow("Channel inbox unavailable");
    expect(adapter.exec).not.toHaveBeenCalled(); expect(adapter.prepare).not.toHaveBeenCalled();
    // Unknown state with a SUCCESSFUL batch: ownership comes from the top-level BEGIN, not from isTransaction.
    adapter.exec.mockImplementation((sql: string) => real.exec(sql));
    adapter.prepare.mockImplementation((sql: string) => real.prepare(sql));
    const fresh = new ChannelInbox({ store: unknownStore });
    real.exec("BEGIN");
    expect(() => fresh.admitAll([{ ...input("inside-unknown"), aliases: [] }])).toThrow("Channel inbox unavailable");
    real.exec("ROLLBACK");
    expect(fresh.admitAll([{ ...input("outside-unknown"), aliases: [] }]).map(item => item.eventId)).toEqual(["outside-unknown"]);
    // Committed, not merely visible on this connection (review #3796): the unmodified connection reports no open
    // transaction, and a second connection to the same file sees the row.
    expect((real as unknown as { isTransaction?: boolean }).isTransaction ?? false).toBe(false);
    const other = await StudioDevStore.open({ location });
    try { expect(new ChannelInbox({ store: other }).pending("slack", "installation-one").map(item => item.eventId)).toEqual(["outside-unknown"]); }
    finally { other.close(); }
  });

  // review #3796/#3805: records are serialized without running any serializer hook (own data only), so a host hook
  // cannot run or re-enter the inbox during staging or inside the transaction; a known caller transaction is refused
  // before staging; a batch with nothing to write takes no write lock; a storeless inbox does not serialize at all.
  it("stages batches without serializer hooks, refuses caller transactions first, skips no-op batches", async () => {
    const { store } = await database();
    const inbox = new ChannelInbox({ store });
    inbox.admitAll([{ ...input("seen"), aliases: [] }]);
    const exec = vi.spyOn(store.sqlite, "exec");
    let hooks = 0;
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    Object.defineProperty(Object.prototype, "toJSON", { configurable: true, writable: true,
      value(this: unknown) { hooks += 1; inbox.admitAll([{ ...input(`nested-${hooks}`), aliases: [] }]); return this; } });
    try {
      expect(inbox.admitAll([{ ...input("hooked"), aliases: [], payload: { text: "q", nested: { at: [1, { deep: true }] } } }]).map(item => item.eventId)).toEqual(["hooked"]);
      // A known-state adapter (explicit isTransaction, SQL forwarded to the native handle) so the guard is exercised on any
      // Node version (review #3915). A staging-sensitive input (a function cannot be structured-cloned): the refusal must
      // come before any staging.
      const known = new ChannelInbox({ store: { sqlite: { isTransaction: true,
        exec: (sql: string) => store.sqlite.exec(sql), prepare: (sql: string) => store.sqlite.prepare(sql) } } as unknown as StudioDevStore });
      expect(() => known.admitAll([{ ...input("inside"), aliases: [], payload: { f: () => 1 } as unknown as { text: string } }])).toThrow("Channel inbox unavailable");
    } finally { if (previous === undefined) Reflect.deleteProperty(Object.prototype, "toJSON"); else Object.defineProperty(Object.prototype, "toJSON", previous); }
    expect(hooks).toBe(0);
    expect(new ChannelInbox({ store }).pending("slack", "installation-one").map(item => item.eventId)).toEqual(["seen", "hooked"]);
    expect(new ChannelInbox({ store }).pending("slack", "installation-one")[1]!.payload).toEqual({ text: "q", nested: { at: [1, { deep: true }] } });
    exec.mockClear();
    expect(inbox.admitAll([{ ...input("seen"), aliases: [] }]).map(item => item.state)).toEqual(["admitted"]);
    expect(exec.mock.calls.filter(([sql]) => sql.startsWith("BEGIN"))).toEqual([]);
    exec.mockRestore();
    const memory = new ChannelInbox();
    expect(memory.admitAll([{ ...input("big"), aliases: [], payload: { count: 10n } }])[0]!.payload).toEqual({ count: 10n });
  });

  // review #3862: JSON semantics without hooks: boxed primitives unbox, a boxed bigint is refused, a cycle is refused
  // (shared references are fine), and identity keys never run an inherited toJSON either.
  it("serializes boxed primitives, shared references and identities hook-free, refusing cycles and boxed bigints", async () => {
    const { store } = await database();
    const inbox = new ChannelInbox({ store });
    const shared = { k: 1 };
    let hooks = 0;
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    Object.defineProperty(Object.prototype, "toJSON", { configurable: true, writable: true, value(this: unknown) { hooks += 1; return this; } });
    try {
      inbox.admitAll([{ ...input("boxed"), aliases: ["alias-boxed"], payload: { n: new Number(3), s: new String("x"), b: new Boolean(false), a: shared, c: shared } as unknown as { text: string } }]);
    } finally { if (previous === undefined) Reflect.deleteProperty(Object.prototype, "toJSON"); else Object.defineProperty(Object.prototype, "toJSON", previous); }
    expect(hooks).toBe(0);
    expect(new ChannelInbox({ store }).pending("slack", "installation-one")[0]!.payload).toEqual({ n: 3, s: "x", b: false, a: { k: 1 }, c: { k: 1 } });
    expect(() => inbox.admitAll([{ ...input("boxed-bigint"), aliases: [], payload: { n: Object(10n) } as unknown as { text: string } }])).toThrow(TypeError);
    const cyclic: Record<string, unknown> = { text: "loop" }; cyclic.self = cyclic;
    expect(() => inbox.admitAll([{ ...input("cyclic"), aliases: [], payload: cyclic as unknown as { text: string } }])).toThrow(TypeError);
    expect(new ChannelInbox({ store }).pending("slack", "installation-one").map(item => item.eventId)).toEqual(["boxed"]);
  });

  it("rolls back every new batch entry, durably and in memory, when a store write fails mid-batch", async () => {
    const { store } = await database();
    const inbox = new ChannelInbox({ store });
    const write = store.sqlite.prepare.bind(store.sqlite);
    let inserts = 0;
    vi.spyOn(store.sqlite, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("INSERT INTO serve_channel_inbox ") && ++inserts === 2) throw new Error("fixture store write failed");
      return write(sql);
    });
    expect(() => inbox.admitAll([{ ...input("a"), aliases: ["alias-a"] }, { ...input("b"), aliases: [] }])).toThrow("fixture store write failed");
    vi.restoreAllMocks();
    expect(inbox.pending("slack", "installation-one")).toEqual([]);
    expect(new ChannelInbox({ store }).pending("slack", "installation-one")).toEqual([]);
    expect(inbox.admit({ ...input("other"), aliases: ["alias-a"] }).eventId).toBe("other");
  });

  it("ignores a malformed persisted JSON record without losing earlier admissions", async () => {
    const { store } = await database(), inbox = new ChannelInbox({ store });
    inbox.admit(input()); inbox.admit({ ...input("broken"), aliases: [] });
    store.sqlite.prepare("UPDATE serve_channel_inbox SET record = ? WHERE event_id = ?").run('{"state":', "broken");
    expect(new ChannelInbox({ store }).pending("slack", "installation-one").map(item => item.eventId)).toEqual(["event-one"]);
  });

  it("retains a dead-lettered admission and its deduplication aliases across reopen and pruning", async () => {
    const { store, location } = await database(), inbox = new ChannelInbox({ store });
    const item = inbox.admit(input());
    store.sqlite.prepare("UPDATE serve_channel_inbox SET record = ? WHERE event_id = ?")
      .run(JSON.stringify({ ...item, state: "dead-lettered", failure: "run_identity_missing" }), item.eventId);
    store.close();
    const reopened = await StudioDevStore.open({ location }); cleanups.push(() => reopened.close());
    const next = new ChannelInbox({ store: reopened, now: () => item.createdAt + 30 * 24 * 60 * 60 * 1000 });
    next.prune();
    expect(next.get(item)).toMatchObject({ state: "dead-lettered", failure: "run_identity_missing" });
    expect(next.pending("slack", "installation-one")).toEqual([]);
    expect(next.admit(input("mention-event"))).toMatchObject({ eventId: item.eventId, state: "dead-lettered" });
  });

  it("persists Gmail history cursors independently of delivered-item retention", async () => {
    const { store } = await database(), inbox = new ChannelInbox({ store });
    inbox.setCursor("gmail", "mailbox", "100"); inbox.prune();
    expect(new ChannelInbox({ store }).getCursor("gmail", "mailbox")).toBe("100");
    expect(inbox.getCursor("gmail", "other-mailbox")).toBeUndefined();
  });

  it("pruning an expired delivered item drops a reply progress cursor its delivery left behind", async () => {
    const { store } = await database(); let now = 0;
    const inbox = new ChannelInbox({ store, now: () => now, retentionMs: 100 });
    const item = inbox.admit({ ...input("orphan"), aliases: [] }), key = replyProgressKey(item);
    inbox.setCursor("slack", key, "1"); inbox.deliver(item);
    expect(inbox.getCursor("slack", key)).toBeUndefined(); // delivery removes the chunk count
    inbox.setCursor("slack", key, "2"); // left behind: the process stopped, or the delete failed, after the item was marked delivered
    now = 200; inbox.prune();
    expect(inbox.getCursor("slack", key)).toBeUndefined();
    expect(inbox.admit({ ...input("orphan"), aliases: [] }).state).toBe("admitted"); // the item itself was pruned too
  });

  it("a webhook batch that evicts a delivered item drops its left-behind reply progress cursor in the same commit", async () => {
    const { store } = await database(); let now = 0;
    const inbox = new ChannelInbox({ store, now: () => now, retentionMs: 100 });
    const item = inbox.admit({ ...input("evicted"), aliases: [] }), key = replyProgressKey(item);
    inbox.deliver(item); inbox.setCursor("slack", key, "2"); // left behind after the item was marked delivered
    now = 200;
    const write = store.sqlite.prepare.bind(store.sqlite);
    const failing = vi.spyOn(store.sqlite, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("INSERT INTO serve_channel_inbox ")) throw new Error("fixture store write failed");
      return write(sql);
    });
    expect(() => inbox.admitAll([{ ...input("fresh"), aliases: [] }])).toThrow("fixture store write failed");
    failing.mockRestore();
    expect(inbox.getCursor("slack", key)).toBe("2"); // a refused batch evicts nothing, so the count stays with its item
    expect(inbox.admitAll([{ ...input("fresh"), aliases: [] }]).map(admitted => admitted.state)).toEqual(["admitted"]);
    expect(inbox.getCursor("slack", key)).toBeUndefined();
    expect(new ChannelInbox({ store, now: () => now, retentionMs: 100 }).getCursor("slack", key)).toBeUndefined();
    expect(inbox.admitAll([{ ...input("evicted"), aliases: [] }]).map(admitted => admitted.state)).toEqual(["admitted"]); // re-admitted, and its reply starts at chunk 1
  });

  it("a prune whose cursor delete fails keeps the item row, so the next open drops both", async () => {
    const { store } = await database(); let now = 0;
    const inbox = new ChannelInbox({ store, now: () => now, retentionMs: 100 });
    const item = inbox.admit({ ...input("halfway"), aliases: [] }), key = replyProgressKey(item);
    inbox.deliver(item); inbox.setCursor("slack", key, "2"); // left behind after the item was marked delivered
    now = 200;
    const write = store.sqlite.prepare.bind(store.sqlite);
    const failing = vi.spyOn(store.sqlite, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("DELETE FROM serve_channel_inbox_cursors")) throw new Error("fixture cursor delete failed");
      return write(sql);
    });
    expect(() => inbox.prune()).toThrow("fixture cursor delete failed"); // the process could stop here
    failing.mockRestore();
    const reopened = new ChannelInbox({ store, now: () => now, retentionMs: 100 });
    expect(reopened.getCursor("slack", key)).toBeUndefined();
    expect(reopened.admit({ ...input("halfway"), aliases: [] }).state).toBe("admitted");
  });

  it("removes the reply preview cursor on deliver, prune and eviction", async () => {
    const { store } = await database(); let now = 0;
    const inbox = new ChannelInbox({ store, now: () => now, retentionMs: 100 });
    const preview = JSON.stringify({ id: "900" });
    // deliver
    const delivered = inbox.admit({ ...input("delivered"), aliases: [] }), deliveredKey = replyPreviewKey(delivered);
    inbox.setCursor("slack", deliveredKey, preview); expect(inbox.getCursor("slack", deliveredKey)).toBe(preview);
    inbox.deliver(delivered); expect(inbox.getCursor("slack", deliveredKey)).toBeUndefined();
    // prune: a cursor left behind after delivery goes with its expired item
    inbox.setCursor("slack", deliveredKey, preview); now = 200; inbox.prune();
    expect(inbox.getCursor("slack", deliveredKey)).toBeUndefined();
    // eviction by a batch, in memory and in the store
    const evicted = inbox.admit({ ...input("evicted"), aliases: [] }), evictedKey = replyPreviewKey(evicted);
    inbox.deliver(evicted); inbox.setCursor("slack", evictedKey, preview); now = 400;
    expect(inbox.admitAll([{ ...input("fresh"), aliases: [] }]).map(admitted => admitted.state)).toEqual(["admitted"]);
    expect(inbox.getCursor("slack", evictedKey)).toBeUndefined();
    expect(new ChannelInbox({ store, now: () => now, retentionMs: 100 }).getCursor("slack", evictedKey)).toBeUndefined();
    expect(replyPreviewKey(evicted)).not.toBe(replyProgressKey(evicted));
  });

  it("keeps admission, aliases and delivery process-local when no store is supplied", () => {
    const inbox = new ChannelInbox(), item = inbox.admit(input()); inbox.deliver(item);
    expect(inbox.admit(input("mention")).state).toBe("delivered");
    expect(new ChannelInbox().pending("slack", "installation-one")).toEqual([]);
  });
});

const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function jwt(claims: Record<string, unknown>) {
  const value = `${encode({ alg: "RS256", kid: "fixture-key" })}.${encode({ exp: Math.floor(Date.now() / 1000) + 3600, nbf: Math.floor(Date.now() / 1000) - 10, ...claims })}`;
  return `Bearer ${value}.${sign("RSA-SHA256", Buffer.from(value), pair.privateKey).toString("base64url")}`;
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
type Channel = "slack" | "gmail" | "teams";
async function fixture(channel: Channel, maxItems?: number) {
  const { store: firstStore, location } = await database();
  const credential = secret(), upstreamToken = secret(), accessToken = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [];
  const runs: Array<{ id: string; entryId: string; threadId: string; metadata?: Record<string, unknown>;
    policy?: StudioRunView["policy"]; lineage?: StudioRunView["lineage"] }> = [];
  const calls: string[] = [], replies: unknown[] = [], attempts: unknown[] = [], historyReads: string[] = [];
  const state = { hold: "join", historyId: "101", historyHold: false, providerFails: false, okSends: undefined as number | undefined, runExpired: false, output: "durable reply" as unknown,
    now: Date.now(), lookupFailure: "", lookupMismatch: "" };
  const installation = createHash("sha256").update(JSON.stringify(channel === "slack" ? ["deployment-one", "team-one", "app-one", "greet"]
    : channel === "gmail" ? ["deployment-one", "agent@example.test", "greet"] : ["deployment-one", "app-one", "greet"])).digest("hex");
  let releaseHistory: (() => void) | undefined;
  const upstreamBase = await listen(createServer((req, res) => { void (async () => {
    let raw = ""; for await (const chunk of req) raw += String(chunk);
    const url = new URL(req.url!, "http://fixture.invalid"), body = raw ? JSON.parse(raw) : {};
    calls.push(`${req.method} ${url.pathname}`);
    const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (state.hold === "list" && req.method === "GET" && url.pathname === "/studio/v1/threads") return;
    if (url.pathname === "/studio/v1/threads" && req.method === "GET") return reply({ threads, total: threads.length, nextOffset: null });
    if (url.pathname === "/studio/v1/threads" && req.method === "POST") {
      const thread = { id: "thread-one", entryId: body.entryId, metadata: body.metadata }; threads.push(thread); return reply(thread, 201);
    }
    const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
    if (start && req.method === "POST") {
      if (state.hold === "before-start") return;
      const run = { id: `run-${runs.length + 1}`, entryId: "greet", threadId: start[1]!, metadata: body.metadata }; runs.push(run);
      if (state.hold === "start") return; // Studio persisted the run, but the serve caller never received its id.
      return reply(run, 202);
    }
    if (start && req.method === "GET") {
      if (state.lookupFailure === "list") return reply({ error: "Fixture unavailable" }, 503);
      return reply({ runs: runs.filter(run => run.threadId === start[1]).reverse() });
    }
    const get = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
    if (get && req.method === "GET") {
      if (state.lookupFailure === "get") return reply({ error: "Fixture unavailable" }, 503);
      const run = runs.find(run => run.id === get[1]);
      return reply({ ...run, ...(state.lookupMismatch === "id" ? { id: "other" } : {}),
        ...(state.lookupMismatch === "entry" ? { entryId: "other" } : {}), ...(state.lookupMismatch === "thread" ? { threadId: "other" } : {}) });
    }
    if (url.pathname.endsWith("/join")) {
      if (state.runExpired) return reply({ error: "Run not found" }, 404);
      if (state.hold === "join") return;
      return reply({ ...runs[0], status: "succeeded", output: state.output });
    }
    return reply({}, 404);
  })().catch(() => { res.writeHead(500); res.end(); }); }));
  const slackBase = await listen(createServer((req, res) => { void (async () => {
    let raw = ""; for await (const chunk of req) raw += String(chunk);
    const body = JSON.parse(raw); attempts.push(body);
    if (state.providerFails || (state.okSends !== undefined && replies.length >= state.okSends)) { res.writeHead(503, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: false })); return; }
    replies.push(body);
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, ts: "reply-one" }));
  })(); }));
  const service = "https://smba.trafficmanager.net/teams/";
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    init?.signal?.throwIfAborted();
    if (url.pathname.endsWith("openidconfiguration")) return Response.json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" });
    if (url.pathname.endsWith("/keys") || url.pathname.endsWith("/certs")) return Response.json({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "fixture-key" }] });
    if (url.hostname === "oauth2.googleapis.com" || url.pathname.endsWith("/token")) return Response.json({ access_token: accessToken, expires_in: 3600 });
    if (url.pathname.endsWith("/history")) {
      historyReads.push(url.searchParams.get("startHistoryId")!);
      if (state.historyHold) await new Promise<void>((resolve, reject) => {
        releaseHistory = resolve;
        init?.signal?.addEventListener("abort", () => reject(new Error("fixture closed")), { once: true });
      });
      return Response.json({ historyId: state.historyId, history: [{ messagesAdded: [{ message: { id: "gmail-one" } }] }] });
    }
    if (url.pathname.endsWith("/messages/gmail-one")) return Response.json({ id: "gmail-one", threadId: "gmail-thread", labelIds: ["INBOX"],
      payload: { mimeType: "text/plain", body: { data: Buffer.from("question").toString("base64url") }, headers: [
        { name: "From", value: "ada@example.test" }, { name: "Subject", value: "Question" }, { name: "Message-ID", value: "<one@example.test>" }] } });
    if (url.pathname.endsWith("/messages/send") || url.href.startsWith(`${service}v3/`)) {
      const body = JSON.parse(String(init?.body)); attempts.push(body);
      if (state.providerFails || (state.okSends !== undefined && replies.length >= state.okSends)) return Response.json({ error: "Delivery unavailable" }, { status: 503 });
      replies.push(body); return Response.json({ id: "sent" });
    }
    throw new Error("Unexpected fixture transport request");
  };
  const upstream = { host: "127.0.0.1", port: Number(new URL(upstreamBase).port), token: upstreamToken };
  const slackEvent = { type: "event_callback", team_id: "team-one", api_app_id: "app-one", event_id: "slack-one",
    event: { type: "message", user: "user-one", channel: "channel-one", channel_type: "channel", text: "question", ts: "1700000000.001" } };
  const gmailPush = (historyId = state.historyId) => ({ message: { messageId: `push-${historyId}`,
    data: Buffer.from(JSON.stringify({ emailAddress: "agent@example.test", historyId })).toString("base64") } });
  const teamsEvent = { type: "message", id: "activity-one", channelId: "msteams", serviceUrl: service,
    conversation: { id: "conversation-one", tenantId: "tenant-one" }, channelData: { tenant: { id: "tenant-one" } },
    from: { id: "user-one" }, recipient: { id: "28:app-one" }, text: "question" };
  async function open(store: StudioDevStore) {
    const inbox = new ChannelInbox({ store, now: () => state.now, ...(maxItems === undefined ? {} : { maxItems }) });
    const options = { inbox, upstream, draining: () => false };
    const mount = channel === "slack" ? createSlackChannelMount({ deploymentId: "deployment-one", entryId: "greet", teamId: "team-one", appId: "app-one", botUserId: "bot-one", requireMention: false,
      allowedChannels: ["channel-one"], allowedUsers: ["user-one"], indicators: false, signingSecretRef: { env: "FIXTURE_SIGNING" }, botTokenRef: { env: "FIXTURE_BOT" }, apiBaseUrl: slackBase + "/" },
      { ...options, env: { FIXTURE_SIGNING: credential, FIXTURE_BOT: credential } })
      : channel === "gmail" ? createGmailChannelMount({ deploymentId: "deployment-one", entryId: "greet", address: "agent@example.test", allowedSenders: ["ada@example.test"],
        pushAudience: "fixture-audience", pushServiceAccount: "push@example.test", clientIdRef: { env: "FIXTURE_ID" }, clientSecretRef: { env: "FIXTURE_SECRET" }, refreshTokenRef: { env: "FIXTURE_REFRESH" } },
        { ...options, fetch: transport, env: { FIXTURE_ID: credential, FIXTURE_SECRET: credential, FIXTURE_REFRESH: credential } })
      : createTeamsChannelMount({ deploymentId: "deployment-one", entryId: "greet", appId: "app-one", allowedTenants: ["tenant-one"], allowedUsers: ["user-one"], indicators: false, appPasswordRef: { env: "FIXTURE_PASSWORD" } },
        { ...options, fetch: transport, env: { FIXTURE_PASSWORD: credential } });
    const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(secret()).digest("hex")}`,
      upstream, studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false, mounts: [mount],
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
    const close = async () => { await mount.close(0); await front.close(100); };
    cleanups.push(close);
    const post = (value: unknown = channel === "slack" ? slackEvent : channel === "gmail" ? gmailPush() : teamsEvent) => {
      const body = JSON.stringify(value), timestamp = String(Math.floor(Date.now() / 1000));
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (channel === "slack") Object.assign(headers, { "x-slack-request-timestamp": timestamp,
        "x-slack-signature": `v0=${createHmac("sha256", credential).update(`v0:${timestamp}:${body}`).digest("hex")}` });
      else headers.authorization = jwt(channel === "gmail" ? { iss: "https://accounts.google.com", aud: "fixture-audience", email: "push@example.test", email_verified: true }
        : { iss: "https://api.botframework.com", aud: "app-one" });
      return fetch(`http://127.0.0.1:${front.port}/channels/${channel}/greet`, { method: "POST", headers, body });
    };
    return { inbox, post, close, pending: () => inbox.pending(channel, installation), settle: () => mount.settled() };
  }
  const first = await open(firstStore);
  return { first, runs, calls, replies, attempts, historyReads, state, gmailPush,
    forgetAttempt: () => {
      for (const row of firstStore.sqlite.prepare("SELECT key, record FROM serve_channel_inbox").all()) {
        const item = JSON.parse(String(row.record)); delete item.runAttempted;
        firstStore.sqlite.prepare("UPDATE serve_channel_inbox SET record = ? WHERE key = ?").run(JSON.stringify(item), String(row.key));
      }
    }, releaseHistory: () => { state.historyHold = false; releaseHistory?.(); },
    restart: async () => { await first.close(); firstStore.close(); const store = await StudioDevStore.open({ location }); cleanups.push(() => store.close()); return open(store); } };
}

async function uncertainRun(channel: Channel, hold = "start") {
  const f = await fixture(channel); f.state.hold = "";
  if (channel === "gmail") { await f.first.post(f.gmailPush("100")); await f.first.settle(); }
  f.state.hold = hold;
  expect((await f.first.post()).status).toBe(200);
  await vi.waitFor(() => expect(f.calls).toContain("POST /studio/v1/threads/thread-one/runs"));
  if (hold === "start") await vi.waitFor(() => expect(f.runs).toHaveLength(1));
  const item = f.first.pending().find(item => !item.eventId.startsWith("push:"))!;
  expect(item).toBeDefined(); expect(item.runId).toBeUndefined(); expect(f.replies).toEqual([]);
  f.state.now += 25 * 60 * 60 * 1000; // Inbox replay outlives Studio's 24-hour idempotency-key retention.
  f.state.hold = "";
  return { f, item };
}

describe("channel run admission recovery", () => {
  for (const channel of ["slack"] as const) {
    it(`${channel}: a reply that fails part-way stops at the gap and a restart resumes after the last accepted chunk`, async () => {
      const f = await fixture(channel); f.state.hold = "";
      f.state.output = `${"a".repeat(3000)}\n\n${"b".repeat(3000)}\n\n${"c".repeat(3000)}`;
      f.state.okSends = 1; // chunk 1 is accepted, chunk 2 then fails every attempt
      expect((await f.first.post()).status).toBe(200); await f.first.settle();
      const letter = (body: unknown) => JSON.stringify(body).match(/[abc]{50}/)?.[0]?.[0];
      expect(f.attempts.map(letter)).toEqual(["a", "b", "b", "b"]); // no chunk is sent past the gap
      f.state.okSends = undefined; f.state.runExpired = true;
      const next = await f.restart(); await next.settle();
      expect(f.replies.map(letter)).toEqual(["a", "b", "c"]); // in order; here each accepted chunk was recorded, so none repeats
    }, 30_000);
  }

  for (const channel of ["slack", "gmail", "teams"] as const) {
    it(`${channel} adopts an accepted run after a lost POST response and a 25-hour restart without a second POST`, async () => {
      const { f, item } = await uncertainRun(channel);
      const next = await f.restart(); await next.settle();
      expect(f.calls.filter(call => call === "POST /studio/v1/threads/thread-one/runs")).toHaveLength(1);
      expect(f.calls).toContain("GET /studio/v1/threads/thread-one/runs");
      expect(f.calls).toContain("GET /studio/v1/runs/run-1");
      expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
      expect(next.inbox.get(item)).toMatchObject({ state: "delivered", runId: "run-1", threadId: "thread-one", output: "durable reply" });
      expect((await next.post()).status).toBe(200); await next.settle();
      expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
    });

    it(`${channel} still creates exactly one run for a fresh admission`, async () => {
      const f = await fixture(channel); f.state.hold = "";
      if (channel === "gmail") { await f.first.post(f.gmailPush("100")); await f.first.settle(); }
      expect((await f.first.post()).status).toBe(200); await f.first.settle();
      expect(f.calls.filter(call => call === "POST /studio/v1/threads/thread-one/runs")).toHaveLength(1);
      expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
      expect(f.runs[0]?.metadata).toMatchObject({ channelInboxAdmission: expect.stringMatching(/^[a-f0-9]{64}$/) });
    });

    it(`${channel} adopts the original run after its response returns but recording the run id fails`, async () => {
      const f = await fixture(channel); f.state.hold = "";
      if (channel === "gmail") { await f.first.post(f.gmailPush("100")); await f.first.settle(); }
      vi.spyOn(f.first.inbox, "recordRun").mockImplementationOnce(() => { throw new Error("fixture lost run-id commit"); });
      expect((await f.first.post()).status).toBe(200); await f.first.settle();
      expect(f.runs).toHaveLength(1); expect(f.replies).toEqual([]);
      f.state.now += 25 * 60 * 60 * 1000;
      const next = await f.restart(); await next.settle();
      expect(f.calls.filter(call => call === "POST /studio/v1/threads/thread-one/runs")).toHaveLength(1);
      expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
    });

    // Run metadata is not an authoritative identity (index-only views, retention): past Studio's idempotency
    // window, an unmatched attempted admission is dead-lettered rather than created a second time.
    it(`${channel} dead-letters an unmatched attempted admission on 25-hour replay instead of POSTing again`, async () => {
      const { f, item } = await uncertainRun(channel, "before-start");
      expect(f.runs).toEqual([]);
      const next = await f.restart(); await next.settle();
      expect(f.calls).toContain("GET /studio/v1/threads/thread-one/runs");
      expect(f.calls.filter(call => call === "POST /studio/v1/threads/thread-one/runs")).toHaveLength(1);
      expect(f.runs).toEqual([]); expect(f.replies).toEqual([]);
      expect(next.inbox.get(item)).toMatchObject({ state: "dead-lettered", failure: "run_identity_missing" });
    });

    // A rollback or short retention can delete Studio's idempotency row early, so even inside 24 hours an
    // unmatched attempted admission must not be created again.
    it(`${channel} dead-letters an unmatched attempted admission even one hour after the attempt`, async () => {
      const { f, item } = await uncertainRun(channel, "before-start");
      f.state.now -= 24 * 60 * 60 * 1000;
      const next = await f.restart(); await next.settle();
      expect(f.calls.filter(call => call === "POST /studio/v1/threads/thread-one/runs")).toHaveLength(1);
      expect(f.runs).toEqual([]); expect(f.replies).toEqual([]);
      expect(next.inbox.get(item)).toMatchObject({ state: "dead-lettered", failure: "run_identity_missing" });
    });

    for (const original of ["removed", "unstamped"] as const) {
      it.each(["rerun", "fork", "replay", "copy"] as const)(`${channel} dead-letters an inherited %s stamp when the original is ${original}`, async kind => {
        const { f, item } = await uncertainRun(channel), parent = f.runs[0]!;
        const copied = { ...parent, id: "copied-run" };
        if (kind === "rerun") {
          // Reruns expose both markers; exercise the policy marker independently if lineage is unavailable.
          copied.policy = { multitaskStrategy: null, onDisconnect: "continue", afterSeconds: null, durability: "sync", startAfter: null, rerunOf: parent.id };
        } else {
          copied.lineage = { relation: kind, parentRunId: parent.id, parentCheckpointId: kind === "copy" ? null : "checkpoint-one",
            parentStep: kind === "copy" ? null : 1, rootRunId: parent.id, editedNodeIds: [], inheritedNodeIds: [], reason: null,
            createdAt: new Date(f.state.now).toISOString() };
        }
        f.runs.push(copied);
        if (original === "removed") f.runs.splice(0, 1); else delete parent.metadata;
        const next = await f.restart(); await next.settle();
        expect(f.calls).toContain("GET /studio/v1/runs/copied-run");
        expect(f.calls.filter(call => call === "POST /studio/v1/threads/thread-one/runs")).toHaveLength(1);
        expect(f.calls.filter(call => call.endsWith("/join"))).toEqual([]);
        expect(next.inbox.get(item)).toMatchObject({ state: "dead-lettered", failure: "run_identity_missing" });
        expect(next.inbox.get(item)?.runId).toBeUndefined(); expect(next.inbox.get(item)?.output).toBeUndefined();
        expect(f.attempts).toEqual([]); expect(f.replies).toEqual([]);
      });
    }

    it.each(["list", "get"])(`${channel} does not re-POST when recovery %s fails after 25 hours`, async failure => {
      const { f, item } = await uncertainRun(channel); f.state.lookupFailure = failure;
      const next = await f.restart(); await next.settle();
      expect(f.calls.filter(call => call === "POST /studio/v1/threads/thread-one/runs")).toHaveLength(1);
      expect(f.replies).toEqual([]);
      expect(next.inbox.get(item)).toMatchObject({ state: "admitted" });
      expect(next.inbox.get(item)?.runId).toBeUndefined();
    });
  }

  it.each(["id", "entry", "thread"])("does not adopt or re-POST a recovered run with a mismatched %s", async mismatch => {
    const { f, item } = await uncertainRun("slack"); f.state.lookupMismatch = mismatch;
    const next = await f.restart(); await next.settle();
    expect(f.calls.filter(call => call === "POST /studio/v1/threads/thread-one/runs")).toHaveLength(1);
    expect(f.replies).toEqual([]); expect(next.inbox.get(item)?.runId).toBeUndefined();
  });

  it("matches the inbox admission stamp, not another run on the same thread", async () => {
    const { f, item } = await uncertainRun("slack");
    f.runs.push({ id: "unrelated", entryId: "greet", threadId: "thread-one", metadata: { channelInboxAdmission: "another-admission" } });
    const next = await f.restart(); await next.settle();
    expect(f.calls).toContain("GET /studio/v1/runs/unrelated");
    expect(f.calls.filter(call => call === "POST /studio/v1/threads/thread-one/runs")).toHaveLength(1);
    expect(next.inbox.get(item)).toMatchObject({ state: "delivered", runId: "run-1" }); expect(f.replies).toHaveLength(1);
  });

  it("dead-letters an unstamped legacy admission instead of guessing whether its expired POST ran", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    const { f, item } = await uncertainRun("slack"); f.forgetAttempt();
    delete f.runs[0]!.metadata;
    const next = await f.restart(); await next.settle();
    expect(f.calls.filter(call => call === "POST /studio/v1/threads/thread-one/runs")).toHaveLength(1);
    expect(next.inbox.get(item)).toMatchObject({ state: "dead-lettered", failure: "run_identity_missing" });
    expect(lines).toContain("omega serve: channel inbox dead-lettered (run_identity_missing)\n");
    expect(next.pending()).toEqual([]); expect(f.replies).toEqual([]);
    expect((await next.post()).status).toBe(200); await next.settle();
    expect(f.calls.filter(call => call === "POST /studio/v1/threads/thread-one/runs")).toHaveLength(1);
  });
});

describe("channel inbox output outbox", () => {
  it.each(["", { answer: "durable reply" }, null])("persists delivery-ready output across reopen, including %j", async output => {
    const { store, location } = await database(), inbox = new ChannelInbox({ store });
    const item = inbox.admit(input()); inbox.recordRun(item, "run-one", "studio-thread");
    const text = typeof output === "string" ? output : JSON.stringify(output);
    expect(inbox.recordOutput(item, output)).toBe(text);
    store.close();
    const reopened = await StudioDevStore.open({ location }); cleanups.push(() => reopened.close());
    expect(new ChannelInbox({ store: reopened }).pending("slack", "installation-one"))
      .toMatchObject([{ state: "admitted", runId: "run-one", output: text }]);
  });

  it("bounds persisted output by UTF-8 bytes and refuses oversized output without losing the run or admission", async () => {
    const { store, location } = await database(), inbox = new ChannelInbox({ store });
    const boundary = inbox.admit({ ...input("boundary"), aliases: [] }); inbox.recordRun(boundary, "run-one", "studio-thread");
    const text = "é".repeat(outputMaxBytes / 2);
    expect(Buffer.byteLength(text)).toBe(outputMaxBytes);
    expect(inbox.recordOutput(boundary, text)).toBe(text);
    const oversized = inbox.admit({ ...input("oversized"), aliases: [] }); inbox.recordRun(oversized, "run-two", "studio-thread");
    expect(() => inbox.recordOutput(oversized, text + "x")).toThrow("Channel inbox output too large");
    store.close();
    const reopened = await StudioDevStore.open({ location }); cleanups.push(() => reopened.close());
    const pending = new ChannelInbox({ store: reopened }).pending("slack", "installation-one");
    expect(pending).toMatchObject([{ eventId: "boundary", output: text }, { eventId: "oversized", state: "admitted", runId: "run-two" }]);
    expect(pending[1]?.output).toBeUndefined();
  });

  for (const channel of ["slack", "gmail", "teams"] as const) {
    it(`${channel} replays stored output after a failed provider send even when join would 404, without another run`, async () => {
      const f = await fixture(channel); f.state.hold = "";
      if (channel === "gmail") { await f.first.post(f.gmailPush("100")); await f.first.settle(); }
      f.state.providerFails = true;
      expect((await f.first.post()).status).toBe(200); await f.first.settle();
      // A 503 is transient: Slack and Teams send the chunk 3 times (the bounded retry) before the item stays for the restart.
      expect(f.runs).toHaveLength(1); expect(f.attempts).toHaveLength(channel === "gmail" ? 1 : 3); expect(f.replies).toEqual([]);
      expect(f.calls.filter(call => call.endsWith("/join"))).toHaveLength(1);
      f.state.providerFails = false; f.state.runExpired = true; f.state.output = "must not replace the stored reply";
      const callsBeforeRestart = f.calls.length;
      const next = await f.restart(); await next.settle();
      expect(f.replies).toHaveLength(1); expect(f.replies[0]).toEqual(f.attempts[0]);
      expect(f.runs).toHaveLength(1); expect(f.calls.slice(callsBeforeRestart)).toEqual([]);
      expect((await next.post()).status).toBe(200); await next.settle();
      expect(f.replies).toHaveLength(1); expect(f.runs).toHaveLength(1);
    });

    it(`${channel} refuses an oversized completed output before any provider send and retains its recorded run for recovery`, async () => {
      const f = await fixture(channel); f.state.hold = "";
      if (channel === "gmail") { await f.first.post(f.gmailPush("100")); await f.first.settle(); }
      f.state.output = "é".repeat(outputMaxBytes / 2) + "x";
      expect((await f.first.post()).status).toBe(200); await f.first.settle();
      expect(f.attempts).toEqual([]); expect(f.replies).toEqual([]); expect(f.runs).toHaveLength(1);
      const next = await f.restart(); await next.settle();
      expect(f.attempts).toEqual([]); expect(f.replies).toEqual([]); expect(f.runs).toHaveLength(1);
    });

    it(`${channel} does not send a successful output when persisting it fails`, async () => {
      const f = await fixture(channel); f.state.hold = "";
      if (channel === "gmail") { await f.first.post(f.gmailPush("100")); await f.first.settle(); }
      vi.spyOn(f.first.inbox, "recordOutput").mockImplementationOnce(() => { throw new Error("fixture store unavailable"); });
      expect((await f.first.post()).status).toBe(200); await f.first.settle();
      expect(f.attempts).toEqual([]); expect(f.replies).toEqual([]); expect(f.runs).toHaveLength(1);
      const next = await f.restart(); await next.settle();
      expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
    });
  }
});

describe("Gmail inbox capacity", () => {
  it("reserves only one materialization slot for an admitted Gmail push without evicting pending work", () => {
    const inbox = new ChannelInbox({ maxItems: 1 });
    const push = inbox.admit({ channel: "gmail", installation: "mailbox", eventId: "push:101", threadKey: "mailbox", payload: { kind: "push" } });
    const message = { channel: "gmail" as const, installation: "mailbox", eventId: "message:one", threadKey: "mail-thread", payload: { kind: "message" } };
    expect(() => inbox.admit(message)).toThrow("Channel inbox full");
    const item = inbox.admit(message, push);
    expect(inbox.pending("gmail", "mailbox")).toEqual([push, item]);
    expect(() => inbox.admit({ ...message, eventId: "message:two" }, push)).toThrow("Channel inbox full");
    inbox.deliver(item);
    expect(inbox.admit({ ...message, eventId: "message:two" }, push).state).toBe("admitted");
    expect(inbox.get(push)?.state).toBe("admitted");
  });

  for (const maxItems of [1, 2]) {
    it.each(["release", "restart"])(`delivers an allowed message with ${maxItems} pending pushes at capacity after %s`, async mode => {
      const f = await fixture("gmail", maxItems); f.state.hold = "";
      expect((await f.first.post(f.gmailPush("100"))).status).toBe(200); await f.first.settle();
      f.state.historyHold = true;
      for (let index = 1; index <= maxItems; index++) {
        f.state.historyId = String(100 + index);
        expect((await f.first.post(f.gmailPush())).status).toBe(200);
        if (index === 1) await vi.waitFor(() => expect(f.historyReads).toHaveLength(1));
      }
      expect(f.runs).toEqual([]); expect(f.replies).toEqual([]);
      f.state.historyHold = false;
      const next = mode === "restart" ? await f.restart() : (f.releaseHistory(), f.first);
      await next.settle();
      expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
      const installation = createHash("sha256").update(JSON.stringify(["deployment-one", "agent@example.test", "greet"])).digest("hex");
      expect(next.inbox.pending("gmail", installation)).toEqual([]);
      expect(next.inbox.getCursor("gmail", installation)).toBe(f.state.historyId);
    });
  }
});

describe("channel inbox restart delivery", () => {
  for (const channel of ["slack", "gmail", "teams"] as const) {
    it.each(["list", "join"])(`${channel} re-drives an admitted event after restart at %s and deduplicates a delivered retry`, async hold => {
      const f = await fixture(channel); f.state.hold = hold;
      if (channel === "gmail") { expect((await f.first.post(f.gmailPush("100"))).status).toBe(200); await f.first.settle(); }
      expect((await f.first.post()).status).toBe(200);
      await vi.waitFor(() => expect(f.calls.some(call => hold === "list" ? call === "GET /studio/v1/threads" : call.endsWith("/join"))).toBe(true));
      expect(f.replies).toEqual([]);
      f.state.hold = "";
      const next = await f.restart(); await next.settle();
      expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
      f.state.historyId = "102"; // Another Gmail history notification referring to the same message id.
      expect((await next.post()).status).toBe(200); await next.settle();
      expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
      if (channel === "slack") {
        expect((await next.post({ type: "event_callback", team_id: "team-one", api_app_id: "app-one", event_id: "mention-alias",
          event: { type: "app_mention", user: "user-one", channel: "channel-one", text: "question", ts: "1700000000.001" } })).status).toBe(200);
        await next.settle(); expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
      }
    });

    it(`${channel} refuses acknowledgement when durable admission fails and accepts a later retry`, async () => {
      const f = await fixture(channel); f.state.hold = "";
      if (channel === "gmail") { await f.first.post(f.gmailPush("100")); await f.first.settle(); }
      vi.spyOn(f.first.inbox, "admit").mockImplementationOnce(() => { throw new Error("fixture store unavailable"); });
      expect((await f.first.post()).status).toBe(503);
      await f.first.settle(); expect(f.runs).toEqual([]); expect(f.replies).toEqual([]);
      expect((await f.first.post()).status).toBe(200); await f.first.settle();
      expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
    });
  }

  it("Gmail persists a push before its 200 even when history has not returned, then resumes it after restart", async () => {
    const f = await fixture("gmail"); f.state.hold = "";
    await f.first.post(f.gmailPush("100")); await f.first.settle();
    f.state.historyHold = true;
    expect((await f.first.post()).status).toBe(200);
    expect(f.runs).toEqual([]); expect(f.replies).toEqual([]);
    const restarting = f.restart();
    // close aborts the held transport; the new instance must recover from the persisted push and cursor.
    await new Promise<void>(resolve => setImmediate(resolve)); f.releaseHistory();
    const next = await restarting; await next.settle();
    expect(f.runs).toHaveLength(1); expect(f.replies).toHaveLength(1);
  });
});
