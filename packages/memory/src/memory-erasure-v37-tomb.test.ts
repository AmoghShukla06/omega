import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, type MemoryStore } from "./stores/memory.js";

// v3.7 item 7 (b2wn1-file-tombstone-owner; fi-security rulings on v3.6, lead steer). Evidence class: deterministic fixture: a plain file
// store's document carries one crafted log entry (as an administrator's import of a crafted log would), then the public tombstone() runs. No model,
// no network. Synthetic canary only.
//
// A file store's tombstone scrub redacts the parked id's own log entries. An entry of that id whose `before` snapshot names ANOTHER OWNER (or no owner)
// is not attributable to the parked record, so the scrub leaves it byte-identical (it is counted by a later verify). cross-org: no (same organization;
// a logged snapshot carries no organization). CONTROL: an entry whose snapshots have the parked record's own owner is scrubbed.

const TEXT = "ZZV37_TOMB_SYNTH_CANARY private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const PLACE = {
  scope: "session" as const,
  orgId: "org-a",
  ownerId: "owner-a",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-a",
};
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("b2wn1-file-tombstone-owner: the tombstone scrub writes only the parked record's own owner's entries", () => {
  for (const [label, owner, written] of [
    ["another owner", "owner-zz-b", false],
    ["no owner (empty)", "", false],
    ["the parked record's own owner (control)", "owner-a", true],
  ] as const) {
    it(`tomb RED before snapshot with ${label}: ${written ? "scrubbed" : "byte-identical"}`, async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v37-tomb-"));
      dirs.push(dir);
      const file = path.join(dir, "memory.json"),
        make = () => new FileMemoryStore(file, { tenancy: "multi-tenant", encryption: false });
      const parked = await make().put({
        ...PLACE,
        content: "parked note",
        tags: [],
        importance: 0.5,
      } as Parameters<MemoryStore["put"]>[0]);
      const doc = JSON.parse(await readFile(file, "utf8")) as {
        operations: Array<Record<string, unknown>>;
      };
      const put = doc.operations.find((op) => op["memoryId"] === parked.id)!;
      const { orgId: _o, ...logged } = { ...(put["after"] as Record<string, unknown>) };
      void _o;
      const crafted = {
        id: "memop_crafted_v37_tomb",
        kind: "record.update",
        createdAt: put["createdAt"],
        memoryId: parked.id,
        before: { ...logged, ownerId: owner, content: TEXT },
        after: { ...logged },
      };
      doc.operations.push(crafted);
      await writeFile(file, JSON.stringify(doc));
      expect(
        await make().tombstone(parked.id, { reason: "evict", ...admin }),
        "fixture: the record is parked",
      ).toBeDefined();
      const held = JSON.parse(await readFile(file, "utf8")) as {
        operations: Array<Record<string, unknown>>;
      };
      const after = held.operations.find((op) => op["id"] === crafted.id);
      if (written)
        expect(
          JSON.stringify(after ?? {}),
          "control: the own owner's entry is scrubbed",
        ).not.toContain(TEXT);
      else
        expect(
          JSON.stringify(after),
          "another owner's entry was rewritten by the tombstone scrub",
        ).toBe(JSON.stringify(crafted));
    });
  }
});
