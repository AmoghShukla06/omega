// the value-free supersession marks a records view shows. A record that a later record of the same tenant
// replaces (its `metadata.supersedes` names it) is marked with the replacing id, and the replacing record with the id it
// replaces. Deterministic fixture: synthetic records in an in-memory store.
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import * as supersession from "./memory-supersession.js";

const dana = { scope: "user" as const, ownerId: "dana", workspaceId: "ws-demo", tags: ["user-fact"], importance: 0.9 };
const marks = (records: Parameters<typeof supersession.memorySupersessionMarks>[0]) => supersession.memorySupersessionMarks(records);

describe("memorySupersessionMarks", () => {
  it("marks the corrected record with the id that replaces it, and the newer record with the id it replaces", async () => {
    const store = new InMemoryMemoryStore();
    const lisbon = await store.put({ ...dana, content: "Dana lives in Lisbon." });
    const porto = await store.put({ ...dana, content: "Dana moved to Porto.", metadata: { [supersession.MEMORY_SUPERSEDES_METADATA_KEY]: [lisbon.id] } });
    const marked = marks(await store.list());
    expect(marked.get(lisbon.id)).toEqual({ supersededBy: porto.id });
    expect(marked.get(porto.id)).toEqual({ supersedes: lisbon.id });
    expect(marked.size).toBe(2);
  });

  it("marks each link of a chain, and names the newest record that replaces a twice-corrected one", async () => {
    const store = new InMemoryMemoryStore();
    const lisbon = await store.put({ ...dana, content: "Dana lives in Lisbon." });
    const porto = await store.put({ ...dana, content: "Dana moved to Porto.", metadata: { supersedes: lisbon.id } });
    const braga = await store.put({ ...dana, content: "Dana moved to Braga.", metadata: { supersedes: [porto.id, lisbon.id] } });
    const records = await store.list();
    // One second apart, in the order written: of two records that replace one, the newer is named.
    const marked = marks(records.map((record, index) => ({ ...record, createdAt: new Date(Date.UTC(2026, 10, 1, 9, 0, index)).toISOString() })));
    expect(marked.get(lisbon.id)).toEqual({ supersededBy: braga.id });
    expect(marked.get(porto.id)).toEqual({ supersededBy: braga.id, supersedes: lisbon.id });
    expect(marked.get(braga.id)).toEqual({ supersedes: porto.id });
  });

  it("gives no mark for a link across tenants, to an absent record, to itself, or from an older record", async () => {
    const store = new InMemoryMemoryStore();
    const lisbon = await store.put({ ...dana, content: "Dana lives in Lisbon." });
    await store.put({ ...dana, ownerId: "erin", content: "Erin moved to Porto.", metadata: { supersedes: [lisbon.id] } });
    await store.put({ ...dana, workspaceId: "ws-other", content: "Dana moved to Faro.", metadata: { supersedes: [lisbon.id] } });
    await store.put({ ...dana, content: "Dana likes tea.", metadata: { supersedes: ["mem_absent"] } });
    const self = await store.put({ ...dana, content: "Dana likes green tea." });
    const records = (await store.list()).map((record) => record.id === self.id ? { ...record, metadata: { supersedes: [self.id] } } : record);
    const older = { ...records[0]!, id: "mem_older", createdAt: "2020-01-01T00:00:00.000Z", content: "An older note.", metadata: { supersedes: [lisbon.id] } };
    expect(marks([...records, older]).size).toBe(0);
  });

  it("gives no marks for records without a correction", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ ...dana, content: "Dana lives in Lisbon." });
    await store.put({ ...dana, content: "Dana likes tea." });
    expect(marks(await store.list()).size).toBe(0);
  });
});
