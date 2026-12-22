// The how-to's outcome: every record Alice owns is erased with a verified receipt, the receipts hold a
// hash and not the text, the store file no longer holds her phone number, and nothing else is touched.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { agent, runAgent, SqliteMemoryStore, type ModelProvider } from "@omega/core";
import { createMemoryRecord, FileMemoryStore, InMemoryMemoryStore, verifiablyDeleteMemory, type MemoryBlockCreateInput, type MemoryConnector } from "@omega/memory";
import { eraseUser, eraseUserBlocks, findUserData, main, PHONE, prepareSharedBlockReplacement, readStoreText, replaceSharedBlock, seedShop } from "./erase-a-users-data.ts";

test("the page's output: two receipts, one record for review, nothing of hers left", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { dir } = await main();
  try {
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
      "erased user record: keyed digest 64 hex, links cascaded 1, log entries redacted 3",
      "erased session record: keyed digest 64 hex, links cascaded 0, log entries redacted 1",
      "review by hand: Alice Martins reported the invoice bug on 12 September.",
      "records left: 2, owned by alice: 0",
      "phone number in memory.json: false, in erasures.jsonl: false"
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("each receipt is JSON with the proof fields and a hash of the erased text", async (t) => {
  t.mock.method(console, "log", () => {});
  const { dir, file, log, left } = await main();
  try {
    const receipts = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(receipts.length, 2);
    for (const receipt of receipts) {
      assert.equal(receipt.protocol, "omega-memory-deletion/v0");
      assert.equal(receipt.found, true);
      assert.equal(receipt.deleted, true);
      assert.equal(receipt.verified, true);
      assert.equal(receipt.auditContentResidual, false);
      assert.equal(receipt.reason, "GDPR Art. 17 request REQ-88");
      assert.equal(receipt.requestedBy, "dpo@shop.example");
      assert.equal("content" in receipt, false);
    }
    // The digest is an HMAC of the plain SHA-256, under a subkey of the store's data key
    // (packages/memory/src/stores/memory-audit-digests.ts, memoryErasedDigester). The keyfile holder can check it.
    const sha = createHash("sha256").update(`My phone number is ${PHONE}.`).digest("hex");
    const key = Buffer.from((await readFile(`${file}.key`, "utf8")).trim(), "base64");
    const subkey = createHmac("sha256", key).update("omega.memory.erased-digest.v1/contentSha256").digest();
    assert.equal(receipts[1].contentSha256, createHmac("sha256", subkey).update(sha).digest("hex"));
    assert.notEqual(receipts[1].contentSha256, sha, "a plain hash would let anyone confirm a guess");
    assert.deepEqual(left.map((record) => record.content).sort(), [
      "Alice Martins reported the invoice bug on 12 September.",
      "Bob prefers SMS."
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a plain delete leaves the text in the store file; a wrong id still reads verified", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-test-"));
  try {
    const file = join(dir, "memory.json");
    const store = new FileMemoryStore(file, { writeGate: { redactPii: false } });
    await seedShop(store);
    const { owned } = await findUserData(store, "alice", "Alice Martins", "shop");
    for (const record of owned) assert.equal(await store.delete(record.id), true);
    assert.equal((await readStoreText(file)).includes(PHONE), true, "the operation log keeps it");

    const wrong = await verifiablyDeleteMemory(store, "mem_does_not_exist");
    assert.equal(wrong.found, false);
    assert.equal(wrong.verified, true, "absence reads as verified, so check found first");
    assert.equal(wrong.auditContentResidual, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function seedOrganizations(store: FileMemoryStore) {
  const records = [];
  for (const orgId of ["shop", "other-shop"]) {
    const profile = await store.put({ scope: "user", ownerId: "alice", orgId,
      tags: [], importance: 0.5, content: `Alice Martins profile in ${orgId}.` });
    const chat = await store.put({ scope: "session", ownerId: "alice", orgId,
      sessionId: "chat-1", tags: [], importance: 0.5, content: `Private chat in ${orgId}.` });
    const mention = await store.put({ scope: "workspace", workspaceId: "support", orgId,
      tags: [], importance: 0.5, content: `Alice Martins mentioned in ${orgId}.` });
    const bob = await store.put({ scope: "user", ownerId: "bob", orgId,
      tags: [], importance: 0.5, content: `Bob profile in ${orgId}.` });
    await store.createLink({ sourceId: chat.id, targetId: profile.id, kind: "about" });
    records.push({ orgId, profile, chat, mention, bob });
  }
  const unbound = await store.put({ scope: "user", ownerId: "alice", tags: [],
    importance: 0.5, content: "Alice Martins without an organization." });
  return { records: records as [typeof records[number], typeof records[number]], unbound };
}

test("findUserData scopes both owned records and mentions to the requested organization", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-org-find-"));
  try {
    const store = new FileMemoryStore(join(dir, "memory.json"));
    const { records } = await seedOrganizations(store);
    for (const { orgId, profile, chat, mention } of records) {
      const found = await findUserData(store, "alice", "Alice Martins", orgId);
      assert.deepEqual(found.owned.map(({ id }) => id).sort(), [profile.id, chat.id].sort());
      assert.deepEqual(found.mentions.map(({ id }) => id), [mention.id]);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("eraseUser preserves another organization's same-user records, links and audit content", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-org-delete-"));
  try {
    const file = join(dir, "memory.json");
    const log = join(dir, "erasures.jsonl");
    const store = new FileMemoryStore(file);
    const { records: [target, other], unbound } = await seedOrganizations(store);
    const otherIds = new Set([other.profile.id, other.chat.id, other.mention.id, other.bob.id]);
    const otherLinks = (await store.listLinks()).filter((link) =>
      otherIds.has(link.sourceId) && otherIds.has(link.targetId));
    const otherOperations = (await store.listOperations()).filter((op) =>
      JSON.stringify(op).includes(other.profile.id) || JSON.stringify(op).includes(other.chat.id));

    const { mentions, skippedSharedTranscripts } = await eraseUser(store, "alice", "Alice Martins", log, "shop");
    const reopened = new FileMemoryStore(file);
    const left = await reopened.list();
    assert.ok(left.some(({ id }) => id === other.profile.id),
      "erasing shop/alice must not erase other-shop/alice");
    assert.deepEqual(left.map(({ id }) => id).sort(), [target.mention.id, target.bob.id,
      ...otherIds, unbound.id].sort());
    assert.deepEqual(left.filter(({ id }) => otherIds.has(id)),
      [other.profile, other.chat, other.mention, other.bob]);
    assert.deepEqual(await reopened.listLinks(), otherLinks);
    assert.deepEqual((await reopened.listOperations()).filter((op) =>
      JSON.stringify(op).includes(other.profile.id) || JSON.stringify(op).includes(other.chat.id)),
    otherOperations);
    assert.deepEqual(mentions, [target.mention]);
    assert.deepEqual(skippedSharedTranscripts, []);
    const receipts = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(receipts.length, 2);
    assert.ok(receipts.every((receipt) => receipt.found && receipt.verified &&
      !receipt.auditContentResidual));
    const disk = await readStoreText(file);
    assert.equal(disk.includes(String(target.profile.content)), false);
    assert.equal(disk.includes(String(target.chat.content)), false);
    assert.equal(disk.includes(String(other.profile.content)), true);
    assert.equal(disk.includes(String(other.chat.content)), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("two of the user's records with the same text in two sessions both erase verified as one request", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-set-copy-"));
  try {
    const file = join(dir, "memory.json"), log = join(dir, "erasures.jsonl");
    const store = new FileMemoryStore(file);
    await seedShop(store);
    const copy = await store.put({ scope: "session", ownerId: "alice", orgId: "shop", sessionId: "chat-2",
      agentId: "shop-assistant", tags: ["conversation"], importance: 0.3, content: `My phone number is ${PHONE}.` });
    await eraseUser(store, "alice", "Alice Martins", log, "shop");
    const receipts = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(receipts.length, 3);
    assert.ok(receipts.some((receipt) => receipt.recordId === copy.id));
    assert.ok(receipts.every((receipt) => receipt.found && receipt.verified && !receipt.auditContentResidual));
    assert.equal(receipts.filter((receipt) => receipt.setErase === true).length, 1, "the copy erased first is verified again after the set");
    assert.equal((await readStoreText(file)).includes(PHONE), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("both helpers reject missing or ambiguous organization bindings before reading the store", async (t) => {
  const store = new InMemoryMemoryStore();
  const list = t.mock.method(store, "list", async () => []);
  const invalid: unknown[] = [undefined, null, "", " ", " shop ", [], ["shop"], {}, 42];
  for (const orgId of invalid) {
    await assert.rejects(findUserData(store, "alice", "Alice Martins", orgId as string), /orgId/);
    await assert.rejects(eraseUser(store, "alice", "Alice Martins", "unused.jsonl", orgId as string),
      /orgId/);
  }
  assert.equal(list.mock.callCount(), 0, "an invalid binding must fail before any store access");
});

test("an id you mint yourself is not the stored id, so erasing by it finds nothing", async () => {
  const store = new InMemoryMemoryStore();
  const minted = createMemoryRecord({ scope: "user", ownerId: "alice", tags: [], importance: 0.5, content: "Alice's note." });
  const stored = await store.put(minted);
  assert.notEqual(stored.id, minted.id, "put assigns a new id");
  const byMinted = await verifiablyDeleteMemory(store, minted.id);
  assert.equal(byMinted.found, false);
  assert.equal(byMinted.verified, true);
  assert.equal((await store.list()).length, 1, "the data is still there");
  const byStored = await verifiablyDeleteMemory(store, stored.id);
  assert.equal(byStored.found, true);
  assert.equal((await store.list()).length, 0);
});

test("the guide's erase reaches the working-memory block an agent wrote for the user", async (t) => {
  t.mock.method(console, "log", () => {});
  const marker = "SYNTHETIC-PLAN-v3Lq8Ws02n";
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-blocks-"));
  try {
    const file = join(dir, "memory.json"), log = join(dir, "erasures.jsonl");
    const store = new FileMemoryStore(file);
    await seedShop(store);
    const mine = await store.createBlock({ label: "Working memory", scope: "user", ownerId: "alice", agentIds: ["shop-assistant"],
      tags: ["omega:working-memory:synthetic"], content: `plan: ${marker}-1` });
    await store.updateBlock(mine.id, { content: `plan: ${marker}-2` }, { agentId: "shop-assistant", userId: "alice" });
    await store.createBlock({ label: "Working memory", scope: "user", ownerId: "bob", agentIds: ["shop-assistant"], tags: [], content: "plan: bob keeps his" });
    await eraseUser(store, "alice", "Alice Martins", log, "shop");
    const blocks = await store.listBlocks();
    assert.deepEqual(blocks.map((block) => block.ownerId), ["bob"]);
    assert.equal(JSON.stringify(await store.listOperations()).includes(marker), false);
    assert.equal((await readStoreText(file)).includes(marker), false);
    const receipts = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const blockReceipt = receipts.find((receipt) => receipt.blockId === mine.id);
    assert.equal(blockReceipt?.verified, true);
    assert.equal(blockReceipt?.auditContentResidual, false);
    assert.equal(JSON.stringify(receipts).includes(marker), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the block step refuses a multi-tenant store, so another organization's same-user blocks survive", async (t) => {
  const logged = t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-blocks-mt-"));
  try {
    const file = join(dir, "memory.json"), log = join(dir, "erasures.jsonl");
    const store = new FileMemoryStore(file, { tenancy: "multi-tenant" });
    const shop = await store.createBlock({ label: "Working memory", scope: "user", ownerId: "alice",
      agentIds: ["shop-assistant"], tags: [], content: "plan: shop alice" });
    const other = await store.createBlock({ label: "Working memory", scope: "user", ownerId: "alice",
      agentIds: ["other-shop-assistant"], tags: [], content: "plan: other-shop alice" });
    await assert.rejects(eraseUserBlocks(store, "alice", log, "shop"), /multi-tenant/);
    const left = await new FileMemoryStore(file, { tenancy: "multi-tenant" }).listBlocks();
    assert.deepEqual(left.map(({ id }) => id).sort(), [shop.id, other.id].sort(),
      "a block carries no orgId, so the step cannot tell other-shop's alice from shop's");
    await assert.rejects(readFile(log, "utf8"), { code: "ENOENT" });
    assert.equal(logged.mock.callCount(), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("through a single-org handle over two organizations' data, the block step refuses and erases no block", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-blocks-two-orgs-"));
  try {
    const file = join(dir, "memory.json"), log = join(dir, "erasures.jsonl");
    const store = new FileMemoryStore(file);
    await seedOrganizations(store);
    const shop = await store.createBlock({ label: "Working memory", scope: "user", ownerId: "alice",
      agentIds: ["shop-assistant"], tags: [], content: "plan: shop alice" });
    const other = await store.createBlock({ label: "Working memory", scope: "user", ownerId: "alice",
      agentIds: ["other-shop-assistant"], tags: [], content: "plan: other-shop alice" });
    await assert.rejects(eraseUserBlocks(store, "alice", log, "shop"), /more than one organization/);
    assert.deepEqual((await new FileMemoryStore(file).listBlocks()).map(({ id }) => id).sort(),
      [shop.id, other.id].sort());
    await assert.rejects(readFile(log, "utf8"), { code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function managedTagFor(orgId: string | undefined, agentId: string, ownerId: string) {
  const tuple = [agentId, undefined, orgId, undefined, ownerId, "user", ownerId];
  return "omega:working:v1:" + createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
}

test("a managed block whose tag names another organization makes the block step refuse, even with one org's records", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-blocks-tag-org-"));
  try {
    const file = join(dir, "memory.json"), log = join(dir, "erasures.jsonl");
    const store = new FileMemoryStore(file);
    await store.put({ scope: "user", ownerId: "carol", orgId: "shop", tags: [], importance: 0.5, content: "Carol prefers SMS." });
    const shop = await store.createBlock({ label: "Working memory", scope: "user", ownerId: "alice",
      agentIds: ["assistant"], tags: [managedTagFor("shop", "assistant", "alice")], content: "plan: shop alice" });
    const other = await store.createBlock({ label: "Working memory", scope: "user", ownerId: "alice",
      agentIds: ["assistant"], tags: [managedTagFor("other-shop", "assistant", "alice")], content: "plan: other-shop alice" });
    await assert.rejects(eraseUserBlocks(store, "alice", log, "shop"), /more than one organization/);
    assert.deepEqual((await new FileMemoryStore(file).listBlocks()).map(({ id }) => id).sort(),
      [shop.id, other.id].sort());
    await assert.rejects(readFile(log, "utf8"), { code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function sessionTagFor(orgId: string | undefined, agentId: string, ownerId: string, sessionId: string) {
  const tuple = [agentId, undefined, orgId, undefined, ownerId, "session", sessionId];
  return "omega:working:v1:" + createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
}

test("the guide's erase reaches the default session-scope working-memory block of the user's session", async (t) => {
  t.mock.method(console, "log", () => {});
  const marker = "SYNTHETIC-PLAN-default-session-k3Vn";
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-blocks-session-"));
  try {
    const file = join(dir, "memory.json"), log = join(dir, "erasures.jsonl");
    const store = new FileMemoryStore(file);
    await seedShop(store);
    const mine = await store.createBlock({ label: "Working memory", scope: "session", ownerId: "alice", agentIds: ["shop-assistant"],
      tags: [sessionTagFor("shop", "shop-assistant", "alice", "chat-1")], content: `plan: ${marker}` });
    const bob = await store.createBlock({ label: "Working memory", scope: "session", ownerId: "bob", agentIds: ["shop-assistant"],
      tags: [sessionTagFor("shop", "shop-assistant", "bob", "chat-2")], content: "plan: bob keeps his" });
    await eraseUser(store, "alice", "Alice Martins", log, "shop");
    assert.deepEqual((await store.listBlocks()).map(({ id }) => id), [bob.id]);
    assert.equal((await readStoreText(file)).includes(marker), false);
    assert.equal(JSON.stringify(await store.listOperations()).includes(marker), false);
    const receipts = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(receipts.find((receipt) => receipt.blockId === mine.id)?.verified, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a session-scope block with no matching tag makes the step ask for session ids without identifying the session", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-blocks-session-org-"));
  try {
    const file = join(dir, "memory.json"), log = join(dir, "erasures.jsonl");
    const store = new FileMemoryStore(file);
    await seedShop(store);
    const other = await store.createBlock({ label: "Working memory", scope: "session", ownerId: "alice", agentIds: ["shop-assistant"],
      tags: [sessionTagFor("other-shop", "shop-assistant", "alice", "chat-1")], content: "plan: other-shop alice" });
    await assert.rejects(eraseUser(store, "alice", "Alice Martins", log, "shop"), /session/);
    assert.deepEqual((await new FileMemoryStore(file).listBlocks()).map(({ id }) => id), [other.id]);
    await store.eraseBlock?.(other.id);
    const unrecorded = await store.createBlock({ label: "Working memory", scope: "session", ownerId: "alice", agentIds: ["shop-assistant"],
      tags: [sessionTagFor("shop", "shop-assistant", "alice", "s9")], content: "plan: session without records" });
    await assert.rejects(eraseUserBlocks(store, "alice", log, "shop"), (error: Error) => {
      assert.match(error.message, /pass the block's session ids to eraseUserBlocks/);
      assert.ok(!error.message.includes("s9") && !error.message.includes(unrecorded.id));
      return true;
    });
    assert.deepEqual((await store.listBlocks()).map(({ id }) => id), [unrecorded.id]);
    await eraseUserBlocks(store, "alice", log, "shop", ["s9"]);
    assert.deepEqual(await store.listBlocks(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function seedSharedBlockEdit(store: FileMemoryStore, marker: string) {
  await seedShop(store);
  // A block with no owner, edited by Alice under unboundBlockEdits: the editor's write is this updateBlock.
  const shared = await store.createBlock({ label: "Team notes", scope: "workspace", workspaceId: "support",
    agentIds: ["shop-assistant"], tags: ["omega:agent-written:v1"], content: "bob: ship on Friday." });
  await store.updateBlock(shared.id, { content: `bob: ship on Friday.\nalice: ${marker}` },
    { agentId: "shop-assistant", userId: "alice" });
  return shared;
}

test("a block with no owner that the user edited makes the erase refuse before it erases anything", async (t) => {
  const logged = t.mock.method(console, "log", () => {});
  const marker = "SYNTHETIC-SHARED-EDIT-q7Rt2x";
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-shared-edit-"));
  try {
    const file = join(dir, "memory.json"), log = join(dir, "erasures.jsonl");
    const store = new FileMemoryStore(file);
    const shared = await seedSharedBlockEdit(store, marker);
    const before = await store.list();
    await assert.rejects(eraseUser(store, "alice", "Alice Martins", log, "shop"),
      (error: Error) => /no owner/.test(error.message) && error.message.includes(shared.id) &&
        !error.message.includes(marker));
    assert.deepEqual(await new FileMemoryStore(file).list(), before, "no record is erased");
    assert.equal((await readStoreText(file)).includes(marker), true, "the block is left for the operator");
    await assert.rejects(readFile(log, "utf8"), { code: "ENOENT" }, "no receipt reads verified");
    assert.equal(logged.mock.callCount(), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("after the operator replaces the block, the erase removes the user's text and actor entries", async (t) => {
  t.mock.method(console, "log", () => {});
  const marker = "SYNTHETIC-SHARED-EDIT-m4Hc9p";
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-shared-replace-"));
  try {
    const file = join(dir, "memory.json"), log = join(dir, "erasures.jsonl");
    const store = new FileMemoryStore(file);
    const shared = await seedSharedBlockEdit(store, marker);
    await assert.rejects(eraseUser(store, "alice", "Alice Martins", log, "shop"), /no owner/);
    const plan = await prepareSharedBlockReplacement(store, shared.id, "bob: ship on Friday.");
    const replaced = await replaceSharedBlock(store, shared.id, plan, log);
    await eraseUser(store, "alice", "Alice Martins", log, "shop");
    const reopened = new FileMemoryStore(file);
    assert.deepEqual((await reopened.listBlocks()).map(({ id, content, workspaceId, ownerId, tags }) =>
      ({ id, content, workspaceId, ownerId, tags })), [{ id: replaced.id, content: "bob: ship on Friday.",
      workspaceId: "support", ownerId: undefined, tags: ["omega:agent-written:v1"] }]);
    assert.notEqual(replaced.id, shared.id, "the kept text is under a new id");
    assert.equal((await readStoreText(file)).includes(marker), false);
    assert.equal((await reopened.listOperations()).some((op) => op.actorUserId === "alice"), false);
    const receipts = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(receipts.length, 3);
    assert.ok(receipts.every((receipt) => receipt.verified === true));
    assert.equal(receipts[0].blockId, shared.id);
    assert.equal(JSON.stringify(receipts).includes(marker), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("under the default policy the guide erases a session's working-memory block of a user with no records", async (t) => {
  t.mock.method(console, "log", () => {});
  const marker = "SYNTHETIC-PLAN-unrecorded-r8Tq";
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-blocks-unrecorded-"));
  try {
    const file = join(dir, "memory.json"), log = join(dir, "erasures.jsonl");
    const store = new FileMemoryStore(file);
    await store.put({ scope: "user", ownerId: "bob", orgId: "shop", tags: [], importance: 0.5, content: "Bob prefers SMS." });
    let turn = 0;
    const provider: ModelProvider = { id: "fixture", supports: ["text"], async generate() {
      return turn++ === 0 ? { content: "", toolCalls: [{ id: "edit", name: "update_working_memory", arguments: { content: `plan: ${marker}` } }] }
        : { content: "ok" };
    } };
    const assistant = agent({ id: "shop-assistant", name: "Shop assistant", instructions: "Answer.", model: provider.id,
      memory: { enabled: true, scopes: ["session", "user"] } });
    const result = await runAgent(assistant, "Plan my order.", { providers: [provider], memory: store,
      run: { sessionId: "chat-9", userId: "alice", orgId: "shop" } });
    assert.equal(result.content, "ok");
    assert.equal((await store.list()).some((record) => record.ownerId === "alice"), false, "the default policy writes no records");
    assert.equal((await store.listBlocks({ ownerId: "alice" })).length, 1);

    await eraseUser(store, "alice", "Alice Martins", log, "shop");
    assert.deepEqual(await store.listBlocks({ ownerId: "alice" }), []);
    assert.equal((await readStoreText(file)).includes(marker), false);
    const receipts = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].verified, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a stamped session block written for another organization still makes the block step refuse", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-blocks-stamped-org-"));
  try {
    const file = join(dir, "memory.json"), log = join(dir, "erasures.jsonl");
    const store = new FileMemoryStore(file);
    let turn = 0;
    const provider: ModelProvider = { id: "fixture", supports: ["text"], async generate() {
      return turn++ === 0 ? { content: "", toolCalls: [{ id: "edit", name: "update_working_memory", arguments: { content: "plan: other-shop alice" } }] }
        : { content: "ok" };
    } };
    const assistant = agent({ id: "shop-assistant", name: "Shop assistant", instructions: "Answer.", model: provider.id,
      memory: { enabled: true, scopes: ["session", "user"] } });
    await runAgent(assistant, "Plan my order.", { providers: [provider], memory: store,
      run: { sessionId: "chat-9", userId: "alice", orgId: "other-shop" } });
    const [block] = await store.listBlocks({ ownerId: "alice" });
    assert.equal(block?.metadata?.sessionId, "chat-9");
    await assert.rejects(eraseUser(store, "alice", "Alice Martins", log, "shop"), /session/);
    assert.deepEqual((await new FileMemoryStore(file).listBlocks()).map(({ id }) => id), [block?.id]);
    await assert.rejects(readFile(log, "utf8"), { code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("erase uses exclusive registry ownership, including a session without memory records", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-transcripts-"));
  try {
    const store = new FileMemoryStore(join(dir, "memory.json"));
    await seedShop(store);
    const registry = [
      { orgId: "shop", userId: "alice", sessionId: "no-records" },
      { orgId: "shop", userId: "alice", sessionId: "chat-1" },
      { orgId: "shop", userId: "bob", sessionId: "chat-1" },
      { orgId: "other-shop", userId: "alice", sessionId: "other" }
    ];
    const live = new Set(registry.map(row => row.sessionId));
    const threadStore = {
      clear: async (id: string) => { live.delete(id); },
      load: async (id: string) => live.has(id) ? [{ role: "user" as const, content: "Example" }] : []
    };
    await eraseUser(store, "alice", "Alice Martins", join(dir, "receipts"), "shop", { registry, threadStore });
    assert.deepEqual([...live].sort(), ["chat-1", "other"]);
    live.add("no-records");
    await assert.rejects(eraseUser(store, "alice", "Alice Martins", join(dir, "receipts"), "shop", {
      registry, threadStore: { ...threadStore, clear: async () => {} }
    }), /transcript/i);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a transcript bound to the user and to another principal is reported as skipped, not dropped", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-shared-transcripts-"));
  try {
    const store = new FileMemoryStore(join(dir, "memory.json"));
    await seedShop(store);
    const registry = [
      { orgId: "shop", userId: "alice", sessionId: "private" },
      { orgId: "shop", userId: "alice", sessionId: "shared" },
      { orgId: "shop", userId: "bob", sessionId: "shared" },
      { orgId: "shop", userId: "bob", sessionId: "bob-only" }
    ];
    const live = new Set(registry.map(row => row.sessionId));
    const threadStore = {
      clear: async (id: string) => { live.delete(id); },
      load: async (id: string) => live.has(id) ? [{ role: "user" as const, content: "Example" }] : []
    };
    const result = await eraseUser(store, "alice", "Alice Martins", join(dir, "receipts"), "shop",
      { registry, threadStore });
    assert.deepEqual([...live].sort(), ["bob-only", "shared"], "a shared transcript is not cleared");
    assert.deepEqual(result.skippedSharedTranscripts, ["shared"]);
    assert.deepEqual(result.mentions.map(({ content }) => content),
      ["Alice Martins reported the invoice bug on 12 September."]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

function transcriptFixture(ids: readonly string[]) {
  const live = new Set(ids);
  return { live, threadStore: {
    clear: async (id: string) => { live.delete(id); },
    load: async (id: string) => live.has(id) ? [{ role: "user" as const, content: "Example" }] : []
  } };
}

test("a registry session with a working-memory block and no records is erased in full, with no throw", async (t) => {
  t.mock.method(console, "log", () => {});
  const marker = "SYNTHETIC-PLAN-registry-only-w5Kd";
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-registry-block-"));
  try {
    const file = join(dir, "memory.json"), log = join(dir, "erasures.jsonl");
    const store = new FileMemoryStore(file);
    await seedShop(store);
    const block = await store.createBlock({ label: "Working memory", scope: "session", ownerId: "alice", agentIds: ["shop-assistant"],
      tags: [sessionTagFor("shop", "shop-assistant", "alice", "shop/alice/private")], content: `plan: ${marker}` });
    const registry = [{ orgId: "shop", userId: "alice", sessionId: "shop/alice/private" }];
    const { live, threadStore } = transcriptFixture(["shop/alice/private"]);
    await eraseUser(store, "alice", "Alice Martins", log, "shop", { registry, threadStore });
    assert.deepEqual([...live], [], "the transcript is cleared");
    assert.equal((await store.list()).some((record) => record.ownerId === "alice"), false, "the records are erased");
    assert.deepEqual(await store.listBlocks({ ownerId: "alice" }), [], "the registry session's block is erased");
    assert.equal((await readStoreText(file)).includes(marker), false);
    const receipts = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(receipts.find((receipt) => receipt.blockId === block.id)?.verified, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a block pre-check failure throws before any transcript, record or block is erased", async (t) => {
  const logged = t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-block-precheck-"));
  try {
    const file = join(dir, "memory.json"), log = join(dir, "erasures.jsonl");
    const store = new FileMemoryStore(file);
    await seedShop(store);
    const other = await store.createBlock({ label: "Working memory", scope: "session", ownerId: "alice", agentIds: ["shop-assistant"],
      tags: [sessionTagFor("other-shop", "shop-assistant", "alice", "shop/alice/private")], content: "plan: other-shop alice" });
    const registry = [{ orgId: "shop", userId: "alice", sessionId: "shop/alice/private" }];
    const { live, threadStore } = transcriptFixture(["shop/alice/private"]);
    const before = await store.list();
    await assert.rejects(eraseUser(store, "alice", "Alice Martins", log, "shop", { registry, threadStore }), /session/);
    assert.deepEqual([...live], ["shop/alice/private"], "the transcript is left in place");
    assert.deepEqual(await new FileMemoryStore(file).list(), before, "no record is erased");
    assert.deepEqual((await new FileMemoryStore(file).listBlocks()).map(({ id }) => id), [other.id]);
    await assert.rejects(readFile(log, "utf8"), { code: "ENOENT" }, "no receipt is written");
    assert.equal(logged.mock.callCount(), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an owned block without erase support leaves the private transcript and records intact", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-unsupported-block-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "memory.json"), log = join(dir, "receipts.jsonl");
  const store = new FileMemoryStore(file);
  await seedShop(store);
  const key = "shop/alice/private";
  const block = await store.createBlock({ label: "Working memory", scope: "session", ownerId: "alice", agentIds: ["shop-assistant"],
    tags: [sessionTagFor("shop", "shop-assistant", "alice", key)], content: "plan: synthetic" });
  Object.defineProperty(store, "eraseBlock", { value: undefined });
  const before = await store.list();
  const registry = [{ orgId: "shop", userId: "alice", sessionId: key }];
  const { live, threadStore } = transcriptFixture([key]);
  await assert.rejects(eraseUser(store, "alice", "Alice Martins", log, "shop", { registry, threadStore }), /block/i);
  assert.deepEqual([...live], [key], "the transcript is left in place");
  assert.deepEqual(await new FileMemoryStore(file).list(), before, "no record is erased");
  assert.deepEqual((await store.listBlocks()).map(({ id }) => id), [block.id]);
  await assert.rejects(readFile(log), { code: "ENOENT" });
});

test("a load-only thread store can report shared keys and permits erasing owned records", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-shared-transcripts-load-only-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FileMemoryStore(join(dir, "memory.json"));
  await seedShop(store);
  const registry = [
    { orgId: "shop", userId: "alice", sessionId: "shared" },
    { orgId: "shop", userId: "bob", sessionId: "shared" }
  ];
  const { live, threadStore: { load } } = transcriptFixture(["shared"]);
  const log = join(dir, "receipts.jsonl");
  await assert.rejects(eraseUser(store, "alice", "Alice Martins", log, "shop", {
    registry: registry.slice(0, 1), threadStore: { load }
  }), /must support clear/);
  assert.equal((await store.list()).filter(({ ownerId }) => ownerId === "alice").length, 2);
  await assert.rejects(readFile(log), { code: "ENOENT" });
  const result = await eraseUser(store, "alice", "Alice Martins", log, "shop", { registry, threadStore: { load } });
  assert.deepEqual(result.skippedSharedTranscripts, ["shared"]);
  assert.deepEqual([...live], ["shared"]);
  assert.equal((await store.list()).some(({ ownerId }) => ownerId === "alice"), false);
});

const keptSharedText = "Bob: ship on Friday.";
const erasedSharedText = "SYNTHETIC-RETRY-SHARED-qXp7V";
const sharedBindings = {
  label: "Team notes", scope: "workspace", namespace: "dispatch", workspaceId: "support",
  agentIds: ["shop-assistant"], tags: ["omega:agent-written:v1"], limit: 400
} as const;

async function seedRetryBlock(store: MemoryConnector) {
  const block = await store.createBlock({ ...sharedBindings, content: keptSharedText,
    description: erasedSharedText, metadata: { note: erasedSharedText } });
  await store.updateBlock(block.id, { content: `${keptSharedText}\n${erasedSharedText}` },
    { agentId: "shop-assistant", userId: "retry-subject" });
  return block.id;
}

async function saveRetryPlan(store: MemoryConnector, id: string, path: string) {
  const plan = await prepareSharedBlockReplacement(store, id, keptSharedText);
  assert.deepEqual(plan, { ...sharedBindings, content: keptSharedText, readOnly: false });
  await writeFile(path, JSON.stringify(plan), { flag: "wx", mode: 0o600 });
  return plan;
}

async function readRetryPlan(path: string): Promise<MemoryBlockCreateInput> {
  return JSON.parse(await readFile(path, "utf8"));
}

async function assertRetriedReplacement(store: MemoryConnector, id: string, log: string) {
  const [replacement, ...others] = await store.listBlocks();
  assert.deepEqual(others, []);
  assert.ok(replacement, "the kept text has a replacement after retry");
  assert.notEqual(replacement.id, id);
  assert.equal(replacement.content, keptSharedText);
  assert.equal(replacement.ownerId, undefined);
  for (const [key, value] of Object.entries(sharedBindings)) {
    assert.deepEqual(replacement[key as keyof typeof sharedBindings], value, key);
  }
  const operations = await store.listOperations();
  assert.ok(!JSON.stringify(operations).includes(erasedSharedText));
  assert.ok(!operations.some((op) => op.actorUserId === "retry-subject"));
  const result = await readFile(log, "utf8");
  assert.ok(!result.includes(erasedSharedText));
  const receipt = JSON.parse(result);
  assert.equal(receipt.blockId, id);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.found, false, "the successful retry finds no live original");
}

test("shared-block replacement recovers after a SQLite reader blocks physical erasure", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-shared-wal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "memory.sqlite"), log = join(dir, "receipt.jsonl");
  const store = await SqliteMemoryStore.open(file);
  t.after(() => store.close());
  const id = await seedRetryBlock(store), path = join(dir, "replacement.json");
  const plan = await saveRetryPlan(store, id, path);
  const reader = new DatabaseSync(file);
  try {
    reader.exec("BEGIN");
    const row = reader.prepare("SELECT content FROM omega_memory_blocks WHERE id = ?");
    assert.ok(String(row.get(id)?.content).includes(erasedSharedText));
    const audit = reader.prepare("SELECT after_json, actor_user_id FROM omega_memory_operations WHERE block_id = ? AND kind = 'block.update'");
    await assert.rejects(replaceSharedBlock(store, id, plan, log), /is incomplete/);
    assert.deepEqual(await store.listBlocks(), [], "the old block is logically gone; no replacement is safe at this point");
    assert.ok(String(row.get(id)?.content).includes(erasedSharedText));
    assert.ok(String(audit.get(id)?.after_json).includes(erasedSharedText));
    assert.equal(audit.get(id)?.actor_user_id, "retry-subject");
    assert.ok((await readFile(`${file}-wal`)).includes(Buffer.from(erasedSharedText)));
    await assert.rejects(readFile(log), { code: "ENOENT" });
  } finally {
    reader.close();
  }
  await replaceSharedBlock(store, id, await readRetryPlan(path), log);
  assert.equal(store.physicalErasureResidual(), false);
  for (const candidate of [file, `${file}-wal`, `${file}-shm`]) {
    assert.ok(!(await readFile(candidate)).includes(Buffer.from(erasedSharedText)), candidate);
  }
  await assertRetriedReplacement(store, id, log);
});

test("shared-block replacement recovers after the verified receipt cannot be appended", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-shared-receipt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "memory.json"), log = join(dir, "receipt.jsonl");
  const store = new FileMemoryStore(file);
  const id = await seedRetryBlock(store), path = join(dir, "replacement.json");
  const plan = await saveRetryPlan(store, id, path);
  await mkdir(log);
  await assert.rejects(replaceSharedBlock(store, id, plan, log), { code: "EISDIR" });
  assert.deepEqual(await store.listBlocks(), [], "the old block is gone and no replacement precedes the receipt");
  await rm(log, { recursive: true });

  const reopened = new FileMemoryStore(file);
  await replaceSharedBlock(reopened, id, await readRetryPlan(path), log);
  assert.ok(!(await readStoreText(file)).includes(erasedSharedText));
  await assertRetriedReplacement(reopened, id, log);
});

test("the guide documents erasure of a stamped session block written without an organization", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-blocks-no-org-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FileMemoryStore(join(dir, "memory.json")), log = join(dir, "receipts.jsonl");
  let turn = 0;
  const provider: ModelProvider = { id: "fixture", supports: ["text"], async generate() {
    return turn++ === 0 ? { content: "", toolCalls: [{ id: "edit", name: "update_working_memory", arguments: { content: "plan: dispatch" } }] }
      : { content: "ok" };
  } };
  const assistant = agent({ id: "shop-assistant", name: "Shop assistant", instructions: "Answer.", model: provider.id,
    memory: { enabled: true, scopes: ["session"] } });
  await runAgent(assistant, "Plan my order.", { providers: [provider], memory: store,
    run: { sessionId: "chat-no-org", userId: "alice" } });
  const [block] = await store.listBlocks({ ownerId: "alice" });
  assert.equal(block?.metadata?.sessionId, "chat-no-org");
  assert.deepEqual(await store.list(), []);
  await eraseUser(store, "alice", "Alice Martins", log, "shop");
  assert.deepEqual(await store.listBlocks(), []);
  const receipt = JSON.parse(await readFile(log, "utf8"));
  assert.equal(receipt.blockId, block?.id);
  assert.equal(receipt.verified, true);

  const doc = await readFile(new URL("../../../../../docs/public-docs/how-to/memory/erase-a-users-data.md", import.meta.url), "utf8");
  const stamp = doc.split("\n").find((line) => line.startsWith("4. The runtime stamps"));
  assert.match(stamp ?? "", /requested organization or a run with no organization/);
  assert.match(stamp ?? "", /User-scope tags use the owner id and need no session ids/);
});
