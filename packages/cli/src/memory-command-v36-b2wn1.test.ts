/**
 * v3.6 (RED), item b2wn1 = P2 b2w-N1 (fi-security ruling V36 #3; review #17887 post 49431) through the operator command
 * `omega memory delete <id> --verify --receipt-out <file>` on the default keyed File store (no tenant flag: the administrator path).
 * Defect at BASE 0b00050a: the finding-10 SCRUB (erasureEntryWriteGuard, exact=true) rewrites the record.put/record.update entries of ANOTHER
 * OWNER's live same-org peer on workspace, agent and session scope (bound id equal, owner differs) and on org and global scope, and the receipt
 * reads verified:true. Expected once fixed: the scrub writes only entries whose owner equals the erased record's owner, in every scope; another
 * owner's copy is COUNTED, never written: its record and op-log entries stay byte-identical and the receipt (stdout and file) is not
 * verified:true while the entry holds the erased id and text. CONTROL (finding-10 intended class): a same-owner peer differing only in an
 * unbound id is scrubbed and the receipt verifies true. Evidence class: deterministic fixtures through the public command (no model, no
 * network); synthetic canary ZZV36_B2WN1_CLI_SYNTH_CANARY.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const CONTENT = "Ana ZZV36_B2WN1_CLI_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Place = {
  readonly scope: "user" | "workspace" | "agent" | "session" | "org" | "global";
  readonly ownerId: string;
  readonly workspaceId?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
};
interface Variant {
  readonly name: string;
  readonly erased: Place;
  readonly peer: Place;
}
const otherOwner: readonly Variant[] = [
  {
    name: "workspace scope, bound workspaceId equal, ownerId differs",
    erased: { scope: "workspace", ownerId: "owner-a", workspaceId: "ws-a" },
    peer: { scope: "workspace", ownerId: "owner-b", workspaceId: "ws-a" },
  },
  {
    name: "agent scope, bound agentId equal, ownerId differs",
    erased: { scope: "agent", ownerId: "owner-a", agentId: "agent-a" },
    peer: { scope: "agent", ownerId: "owner-b", agentId: "agent-a" },
  },
  {
    name: "session scope, bound sessionId equal, ownerId differs",
    erased: { scope: "session", ownerId: "owner-a", sessionId: "session-a" },
    peer: { scope: "session", ownerId: "owner-b", sessionId: "session-a" },
  },
  {
    name: "org scope, ownerId differs",
    erased: { scope: "org", ownerId: "owner-a" },
    peer: { scope: "org", ownerId: "owner-b" },
  },
  {
    name: "global scope, ownerId differs",
    erased: { scope: "global", ownerId: "owner-a" },
    peer: { scope: "global", ownerId: "owner-b" },
  },
];
const sameOwnerUnbound: readonly Variant[] = [
  {
    name: "user scope, agentId differs",
    erased: { scope: "user", ownerId: "owner-a", agentId: "agent-a" },
    peer: { scope: "user", ownerId: "owner-a", agentId: "agent-b" },
  },
  {
    name: "agent scope, sessionId differs",
    erased: { scope: "agent", ownerId: "owner-a", agentId: "agent-a", sessionId: "session-a" },
    peer: { scope: "agent", ownerId: "owner-a", agentId: "agent-a", sessionId: "session-b" },
  },
];

let tmp: string;
let storePath: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-ome69v36-b2wn1-cli-"));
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

const record = (place: Place, content: string, metadata?: Record<string, unknown>) =>
  ({
    orgId: "org-a",
    ...place,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as Parameters<FileMemoryStore["put"]>[0];
const quoting = (id: string) => ({ quote: { memoryId: id, field: "content", text: CONTENT } });

/** The erased record and one live peer whose op-log entries (record.put, record.update) hold the erased id and text; the live body is then cleaned. */
async function seed(v: Variant) {
  const store = new FileMemoryStore(storePath);
  const ana = await store.put(record(v.erased, CONTENT));
  const peer = await store.put(record(v.peer, "Bo note", quoting(ana.id)));
  await store.update(peer.id, { metadata: { plain: true } }, { ...admin });
  return { ana, peer };
}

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

describe("v3.6 b2w-N1: omega memory delete --verify on the default keyed File store never writes another owner's same-org peer", () => {
  for (const v of otherOwner) {
    it(`b2wn1 RED cli [${v.name}]: the other owner's record and entries stay byte-identical and the receipt is not verified:true`, async () => {
      const { ana, peer } = await seed(v);
      const before = await held(peer.id);
      expect(
        before.entries.includes(ana.id) && before.entries.includes(CONTENT),
        "fixture: the other owner's entries hold the erased id and text",
      ).toBe(true);
      const { receipt, bytes } = await verifiedErase(ana.id);
      const after = await held(peer.id);
      expect
        .soft(
          after.entries === before.entries,
          "DEFECT b2w-N1: the command wrote another owner's same-org op-log entries",
        )
        .toBe(true);
      expect
        .soft(after.record === before.record, "the command rewrote another owner's live record")
        .toBe(true);
      expect
        .soft(
          receipt.verified,
          "verified:true while another owner's same-scope entry holds the erased id and text",
        )
        .toBe(false);
      expect.soft(JSON.parse(bytes).verified, "the receipt file reads verified:true").toBe(false);
      expect
        .soft(
          [CONTENT, "owner-b", peer.id].some((value) => bytes.includes(value)),
          "the receipt file names a value of the other owner's peer",
        )
        .toBe(false);
    });
  }

  for (const v of sameOwnerUnbound) {
    it(`b2wn1 CONTROL cli [${v.name}]: a same-owner peer differing only in an unbound id is scrubbed and the receipt verifies true`, async () => {
      const { ana, peer } = await seed(v);
      const { receipt } = await verifiedErase(ana.id);
      const after = await held(peer.id);
      expect
        .soft(
          after.entries.includes(CONTENT),
          "the same-owner unbound-id peer's entries still hold the erased text",
        )
        .toBe(false);
      expect.soft(receipt.verified, "the receipt did not verify").toBe(true);
    });
  }
});
