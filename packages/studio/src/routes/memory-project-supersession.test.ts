// GET /studio/v1/memory/records marks a corrected fact. A record that a later record of the same tenant replaces
// (the newer record's `metadata.supersedes`, as memory_remember's `replaces`, the run memory PATCH and omega chat's remember
// write it) answers `supersededBy`, and the newer one `supersedes`; both stay in the default read. A store without
// corrections answers the bytes of its records with no mark, and a link from another tenant names no id. Deterministic fixture: an
// in-memory store with synthetic records, real HTTP.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMemoryStore, type MemoryStore } from "@omega/core";
import { checkResponse, studioAuthorization, studioOpenApiDocument } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve(projectMemory: MemoryStore) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-memory-project-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project: { name: "memory-project-supersession", root: dir, source: "manifest", secretValues: [], entries: [] }, devStore, projectMemory });
  cleanups.push(async () => { await server.close(); devStore.close(); rmSync(dir, { recursive: true, force: true }); });
  return async (url: string) => {
    const response = await fetch(server.url + url, { headers: { authorization: studioAuthorization(server.token) } });
    const text = await response.text();
    const checked = checkResponse(studioOpenApiDocument(), "get", url, response.status, response.headers.get("content-type") ?? "", text);
    expect(checked.violations, `GET ${url}: ${response.status}`).toEqual([]);
    return { status: response.status, records: (JSON.parse(text) as { records: Array<Record<string, unknown>> }).records, text };
  };
}

const dana = { scope: "user" as const, ownerId: "dana", workspaceId: "ws-demo", tags: ["user-fact", "conversation"], importance: 0.9 };

describe("project memory records mark a corrected fact", () => {
  it("answers supersededBy on the older record and supersedes on the newer, and keeps both", async () => {
    const store = new InMemoryMemoryStore();
    const lisbon = await store.put({ ...dana, content: "Dana lives in Lisbon.", metadata: { sessionId: "s1" } });
    const porto = await store.put({ ...dana, content: "Dana moved to Porto.", metadata: { sessionId: "s2", supersedes: [lisbon.id] } });
    const call = await serve(store);
    for (const url of ["/studio/v1/memory/records", "/studio/v1/memory/records?ownerId=dana", "/studio/v1/memory/records?workspaceId=ws-demo&scope=user"]) {
      const answer = await call(url);
      expect(answer.status).toBe(200);
      const byId = new Map(answer.records.map((record) => [record.id, record] as const));
      expect(byId.size, url).toBe(2);
      expect(byId.get(lisbon.id), url).toMatchObject({ content: "Dana lives in Lisbon.", supersededBy: porto.id });
      expect(byId.get(lisbon.id), url).not.toHaveProperty("supersedes");
      expect(byId.get(porto.id), url).toMatchObject({ content: "Dana moved to Porto.", supersedes: lisbon.id });
      expect(byId.get(porto.id), url).not.toHaveProperty("supersededBy");
      expect(answer.text, url).not.toMatch(/"status"/);
    }
    // A filter that selects only the older record still names the record that replaced it (same owner, same tenant).
    const older = await call("/studio/v1/memory/records?sessionId=s1");
    expect(older.records).toEqual([expect.objectContaining({ id: lisbon.id, supersededBy: porto.id })]);
  });

  it("answers a store without corrections in the same bytes as the records it holds", async () => {
    const store = new InMemoryMemoryStore();
    const first = await store.put({ ...dana, content: "Dana lives in Lisbon.", metadata: { sessionId: "s1" } });
    const second = await store.put({ ...dana, content: "Dana likes tea.", metadata: { sessionId: "s1" } });
    const call = await serve(store);
    const answer = await call("/studio/v1/memory/records?ownerId=dana");
    const wire = (record: typeof first) => ({ id: record.id, scope: "user", sessionId: "s1", workspaceId: "ws-demo", ownerId: "dana", kind: "fact",
      content: record.content, createdAt: record.createdAt });
    const expected = [first, second].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).map(wire);
    expect(answer.text).toBe(JSON.stringify({ records: expected }));
  });

  it("names no id across tenants: a link from another owner or workspace marks nothing, while a same-tenant one does", async () => {
    const store = new InMemoryMemoryStore();
    const lisbon = await store.put({ ...dana, content: "Dana lives in Lisbon." });
    const foreign = await store.put({ ...dana, ownerId: "erin", content: "Erin moved to Porto.", metadata: { supersedes: [lisbon.id] } });
    const otherWorkspace = await store.put({ ...dana, workspaceId: "ws-other", content: "Dana moved to Faro.", metadata: { supersedes: [lisbon.id] } });
    const tea = await store.put({ ...dana, content: "Dana likes tea." });
    const greenTea = await store.put({ ...dana, content: "Dana likes green tea.", metadata: { supersedes: [tea.id, "mem_absent"] } });
    const call = await serve(store);
    const dana_ = await call("/studio/v1/memory/records?ownerId=dana&workspaceId=ws-demo");
    expect(dana_.records.find((record) => record.id === tea.id)).toMatchObject({ supersededBy: greenTea.id });
    expect(dana_.records.find((record) => record.id === greenTea.id)).toMatchObject({ supersedes: tea.id });
    expect(dana_.records.find((record) => record.id === lisbon.id)).not.toHaveProperty("supersededBy");
    for (const id of [foreign.id, otherWorkspace.id, "mem_absent"]) expect(dana_.text).not.toContain(id);
    const erin = await call("/studio/v1/memory/records?ownerId=erin");
    expect(erin.records).toHaveLength(1);
    expect(erin.text).not.toContain(lisbon.id);
  });
});
