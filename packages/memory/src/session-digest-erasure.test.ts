import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { SESSION_DIGEST_TAG, sessionDigestOf, writeSessionDigests } from "./session-digest.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("session-digest erasure persistence", () => {
  it("refreshes stored digest records on partial turn erasure and deletes them when all source turns are erased", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const secretText = "My private medical diagnosis is ZYX-998877.";
    const keepText = "I prefer morning standups at 9am.";
    const turn1 = await store.put({
      scope: "workspace",
      workspaceId: "ws-erasure",
      sessionId: "sess-1",
      kind: "episodic",
      content: secretText,
      tags: [],
      importance: 0.7,
      metadata: {
        source: { timestamp: "2026-01-10T09:00:00.000Z" },
        conversation: { sessionId: "sess-1", turnIndex: 1, role: "user" },
      },
    });
    const turn2 = await store.put({
      scope: "workspace",
      workspaceId: "ws-erasure",
      sessionId: "sess-1",
      kind: "episodic",
      content: keepText,
      tags: [],
      importance: 0.7,
      metadata: {
        source: { timestamp: "2026-01-10T09:05:00.000Z" },
        conversation: { sessionId: "sess-1", turnIndex: 2, role: "user" },
      },
    });

    await writeSessionDigests(store, {
      sessionId: "sess-1",
      identity: { workspaceId: "ws-erasure" },
      digester: {
        digest: async ({ turns }) => turns.map((t) => ({ text: t.content, sourceId: t.id })),
      },
    });

    const beforeDigests = (await store.list()).filter((r) => r.tags.includes(SESSION_DIGEST_TAG));
    expect(beforeDigests.length).toBe(1);
    expect(beforeDigests[0]!.content).toContain("ZYX-998877");

    // Erase turn1 -> digest must be refreshed in place with secretText gone from raw stored record
    const receipt1 = await verifiablyDeleteMemory(store, turn1.id);
    expect(receipt1.deleted).toBe(true);
    expect(receipt1.sessionDigestsRefreshed).toBe(1);
    expect(receipt1.sessionDigestsRemoved).toBeUndefined();

    const afterFirst = (await store.list()).filter((r) => r.tags.includes(SESSION_DIGEST_TAG));
    expect(afterFirst.length).toBe(1);
    expect(afterFirst[0]!.content).not.toContain("ZYX-998877");
    expect(afterFirst[0]!.content).toContain(keepText);
    const parsed1 = sessionDigestOf(afterFirst[0]!);
    expect(parsed1?.sentences.map((s) => s.sourceId)).toEqual([turn2.id]);

    // Erase turn2 -> digest has 0 surviving sentences and must be deleted completely
    const receipt2 = await verifiablyDeleteMemory(store, turn2.id);
    expect(receipt2.deleted).toBe(true);
    expect(receipt2.sessionDigestsRemoved).toBe(1);
    expect(receipt2.sessionDigestsRefreshed).toBeUndefined();

    const afterSecond = (await store.list()).filter((r) => r.tags.includes(SESSION_DIGEST_TAG));
    expect(afterSecond.length).toBe(0);
  });

  it("removes erased turn text from persisted FileMemoryStore disk bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-digest-erase-"));
    dirs.push(dir);
    const filePath = join(dir, "memory.json");
    const store = new FileMemoryStore(filePath, { encryption: false, embedder: null });
    const secretText = "CONFIDENTIAL-SSN-TOKEN-445566";
    const turn = await store.put({
      scope: "workspace",
      workspaceId: "ws-file",
      sessionId: "sess-file",
      kind: "episodic",
      content: secretText,
      tags: [],
      importance: 0.7,
      metadata: {
        source: { timestamp: "2026-01-11T10:00:00.000Z" },
        conversation: { sessionId: "sess-file", turnIndex: 1, role: "user" },
      },
    });
    await writeSessionDigests(store, {
      sessionId: "sess-file",
      identity: { workspaceId: "ws-file" },
      digester: {
        digest: async ({ turns }) => turns.map((t) => ({ text: t.content, sourceId: t.id })),
      },
    });
    expect(readFileSync(filePath, "utf8")).toContain(secretText);

    const receipt = await verifiablyDeleteMemory(store, turn.id);
    expect(receipt.verified).toBe(true);
    expect(receipt.sessionDigestsRemoved).toBe(1);
    expect(readFileSync(filePath, "utf8")).not.toContain(secretText);
  });
});
