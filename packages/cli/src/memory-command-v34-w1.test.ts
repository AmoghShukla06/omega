/**
 * v3.4 (RED), item w1 = P2 bar3-W1 (STEER 1 (b)) through the operator command `omega memory delete <id> --verify --receipt-out <file>`
 * on the default keyed File store (no tenant flag: the administrator path). Defect at the start head 42771515: the P1-10 fact erase deletes a
 * same-org conversation fact of ANOTHER OWNER on a session, agent or workspace scope (ownerId is not the bound id) that names the erased
 * record, and the receipt reads verified:true. Expected once fixed: that record and its op-log entries stay byte-identical, and the receipt
 * reads verified:false (resid-P110-exact closed by counting, value-free reason). Positive control: the erased record's own-owner fact is erased.
 * Evidence class: deterministic fixtures through the public command (no model, no network); synthetic canary ZZV34_W1_CLI_SYNTH_CANARY.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const OBJECT_CANARY = "ZZV34_W1_CLI_SYNTH_CANARY";
type Scope = "session" | "agent" | "workspace";
type Binding = {
  orgId: string;
  ownerId: string;
  workspaceId: string;
  agentId: string;
  sessionId: string;
};
const base: Binding = {
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};

let tmp: string;
let storePath: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-ome69v34-w1-cli-"));
  storePath = path.join(tmp, "memory.json");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function verifiedErase(
  id: string,
): Promise<{ readonly receipt: any; readonly bytes: string }> {
  const chunks: string[] = [],
    receiptPath = path.join(tmp, "receipt.json");
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => chunks.push(chunk) },
    stdin: (async function* () {})(),
  };
  await memoryCommand(
    ["delete", id, "--store", storePath, "--verify", "--receipt-out", receiptPath, "--json"],
    io,
  );
  return {
    receipt: JSON.parse(chunks.join("")).receipt,
    bytes: await readFile(receiptPath, "utf8"),
  };
}

const source = (sessionId: string) => ({
  version: "omega-conversation-raw/v1",
  conversationId: "conv-1",
  sessionId,
  turnIndex: 0,
  turnId: "t1",
  speaker: "ana",
  role: "user",
  coordinateSystem: "stored-record",
  originalSpan: { start: 0, end: 30 },
  participants: [{ id: "ana", name: "Ana" }],
});
const turnOf = (scope: Scope, binding: Binding) => ({
  ...binding,
  scope,
  kind: "episodic" as const,
  content: "Ana shared her contact detail for the trip",
  tags: ["conversation"],
  importance: 0.3,
  metadata: { source: source(binding.sessionId) },
});
const factOf = (scope: Scope, binding: Binding, turnId: string) => ({
  ...binding,
  scope,
  kind: "semantic" as const,
  content: "Ana shared a contact detail",
  tags: ["conversation", "conversation-fact"],
  importance: 0.5,
  metadata: {
    source: source(binding.sessionId),
    fact: {
      version: "omega-conversation-fact/v1",
      canonicalKey: JSON.stringify(["omega-conversation-fact/v1", "ana", "shared", OBJECT_CANARY]),
      subjectId: JSON.stringify(["conv-1", "participant", "ana"]),
      subject: "Ana",
      relation: "shared",
      object: OBJECT_CANARY,
      assertionStatus: "asserted",
      negated: false,
      event: false,
      sourceRecordIds: [turnId],
      sourceTurnIds: ["t1"],
      sourceSpans: [{ recordId: turnId, turnId: "t1", start: 0, end: 10, quote: "Ana shared" }],
      participants: [{ id: "ana", name: "Ana" }],
    },
  },
});

/** The stored JSON of one record and of its op-log entries, read through a fresh default (keyed) store object. */
async function held(id: string): Promise<{ readonly record: string; readonly entries: string }> {
  const store = new FileMemoryStore(storePath);
  return {
    record: JSON.stringify(
      (await store.list(undefined, { allTenants: true })).find((record) => record.id === id) ??
        null,
    ),
    entries: JSON.stringify(
      (await store.listOperations()).filter((operation) => operation.memoryId === id),
    ),
  };
}

describe("v3.4 bar3-W1: omega memory delete --verify on the default keyed File store", () => {
  for (const scope of ["session", "agent", "workspace"] as const) {
    it(`w1 RED cli ${scope} scope: another owner's same-org fact naming the erased id stays byte-identical, the own-owner fact is erased, receipt verified:false`, async () => {
      const store = new FileMemoryStore(storePath);
      const t1 = await store.put(turnOf(scope, base)),
        own = await store.put(factOf(scope, base, t1.id));
      const foreign = await store.put(factOf(scope, { ...base, ownerId: "owner-b" }, t1.id));
      const before = await held(foreign.id);
      expect(
        before.record,
        "fixture: the other owner's fact is live and names the erased turn",
      ).toContain(t1.id);
      const { receipt, bytes } = await verifiedErase(t1.id);
      const after = await held(foreign.id);
      expect
        .soft(
          after.record === before.record,
          "DEFECT bar3-W1: the command removed or rewrote another owner's same-org fact",
        )
        .toBe(true);
      expect
        .soft(
          after.entries === before.entries,
          "DEFECT bar3-W1: the command wrote another owner's op-log entries",
        )
        .toBe(true);
      expect
        .soft(
          (await held(own.id)).record === "null",
          "positive control: the erased record's own-owner fact survived",
        )
        .toBe(true);
      expect
        .soft(
          receipt.verified,
          "resid-P110-exact: verified:true while another owner's same-scope fact naming the erased id is live",
        )
        .toBe(false);
      expect.soft(JSON.parse(bytes).verified, "the receipt file reads verified:true").toBe(false);
      expect
        .soft(
          [OBJECT_CANARY, "owner-b", foreign.id].some((value) => bytes.includes(value)),
          "the receipt file names a value of the other owner's fact",
        )
        .toBe(false);
    });
  }

  it("w1 positive control cli workspace scope: the own-owner fact (every id equal) is erased, receipt verified:true", async () => {
    const store = new FileMemoryStore(storePath);
    const t1 = await store.put(turnOf("workspace", base)),
      own = await store.put(factOf("workspace", base, t1.id));
    const { receipt } = await verifiedErase(t1.id);
    expect
      .soft((await held(own.id)).record === "null", "the own-owner derived fact survived the erase")
      .toBe(true);
    expect.soft(receipt.verified, "the receipt did not verify").toBe(true);
  });
});
