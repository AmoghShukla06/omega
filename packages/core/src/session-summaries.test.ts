import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, assembleContextPack, renderContextPack, type AgentSpec } from "./index.js";

const recap = "What did we talk about?";
const workspaceId = "ceramic-studio";
const budget = 1800;
// a recap row needs an exact owner, so the turns and the run name one (userId "pat").
const ownerId = "pat";

async function fixture() {
  const memory = new InMemoryMemoryStore();
  const turn = (conversationId: string, sessionId: string, turnIndex: number, content: string, workspace = workspaceId, quarantined = false) => {
    const role = turnIndex === 0 ? "user" : "assistant";
    return memory.put({
      workspaceId: workspace, ownerId, scope: "workspace", kind: "episodic", importance: 0.3, tags: ["conversation"], content,
      metadata: {
        ...(quarantined ? { omegaQuarantine: { quarantined: true } } : {}),
        source: { version: "conversation-raw/v1", conversationId, sessionId, turnIndex, turnId: `${sessionId}:${turnIndex}`,
          speaker: role, role, timestamp: `2026-01-${conversationId === "kiln" ? "02" : "09"}T10:0${turnIndex}:00.000Z`,
          coordinateSystem: "stored-record", originalSpan: { start: 0, end: content.length }, participants: [] }
      }
    });
  };
  // Same local session and turn coordinates in two conversations. Deliberately reverse insertion order.
  const sails = await turn("sloop", "morning", 1, "Rigging tension stabilized.");
  const glaze = await turn("kiln", "morning", 1, "Cobalt glaze vitrified.");
  const hull = await turn("sloop", "morning", 0, "Cedar hull caulking finished.");
  const clay = await turn("kiln", "morning", 0, "Porcelain firing succeeded.");
  const hidden = await turn("kiln", "morning", 0, "Foreign beryllium.", "metal-studio");
  const held = await turn("kiln", "morning", 2, "Sequestered vermilion.", workspaceId, true);
  return { memory, sails, glaze, hull, clay, hidden, held };
}

function assemble(memory: InMemoryMemoryStore, text = recap, retrieval?: object, contextBudget = budget) {
  const agent: AgentSpec = { id: "studio", name: "Studio", instructions: "Use citations.", model: "echo",
    memory: { enabled: true, scopes: ["workspace"], contextBudget, ...(retrieval === undefined ? {} : { retrieval }) } };
  return assembleContextPack({ memory, agent, input: { input: text, workspaceId, userId: ownerId },
    context: { runId: "run", traceId: "trace", sessionId: "today", workspaceId, agent } });
}

describe("session summaries in runtime recall", () => {
  it("serves disjoint, source-cited topics on a topic-free recap, without another search or durable record", async () => {
    const { memory, clay, hull, glaze, sails } = await fixture();
    const before = (await memory.list()).map(row => row.id).sort();
    const search = vi.spyOn(memory, "search");
    const pack = await assemble(memory);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0]?.[0].retrieval).toMatchObject({ sessionSummaries: true, episodicContext: true });
    expect((await memory.list()).map(row => row.id).sort()).toEqual(before);
    const ids = pack.entries.map(entry => entry.record.id);
    expect(ids.some(id => id === clay.id || id === glaze.id)).toBe(true);
    expect(ids.some(id => id === hull.id || id === sails.id)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    const rendered = renderContextPack(pack);
    for (const { citation, record } of pack.entries) {
      const source = [clay, hull, glaze, sails].find(row => row.id === record.id);
      expect(source).toBeDefined();
      expect(citation).toBe(`mem:${record.id}`);
      expect(rendered).toContain(citation);
      expect(rendered).toContain(source!.content);
    }
    for (const [first, second] of [[clay, glaze], [hull, sails]] as const) {
      if (ids.includes(first.id) && ids.includes(second.id)) {
        expect(rendered.indexOf(first.content)).toBeLessThan(rendered.indexOf(second.content));
      }
    }
    expect(pack.totalEstimatedTokens).toBeLessThanOrEqual(budget);
    expect(renderContextPack(await assemble(memory))).toBe(rendered);
  });

  it("an isolated opt-out keeps ordinary point recall and the remaining runtime policy", async () => {
    const { memory, clay } = await fixture();
    const search = vi.spyOn(memory, "search");
    const off = { sessionSummaries: false };
    const offRecap = await assemble(memory, recap, off);
    expect(offRecap.entries).toHaveLength(0);
    expect(search.mock.calls[0]?.[0].retrieval).toMatchObject({ mode: "hybrid", episodicContext: true });
    const point = "Porcelain firing";
    const ordinary = await assemble(memory, point, off);
    expect(ordinary.sessionGroupedContext).toBe(true);
    expect(ordinary.entries.map(entry => entry.record.id)).toContain(clay.id);
    expect(renderContextPack(await assemble(memory, point))).toBe(renderContextPack(ordinary));
  });

  it("does not resurrect removed, quarantined or cross-workspace support on a later recap", async () => {
    const { memory, hull, clay, hidden, held, glaze, sails } = await fixture();
    await assemble(memory);
    await memory.delete(clay.id);
    const after = await assemble(memory);
    const ids = after.entries.map(entry => entry.record.id);
    expect(ids.some(id => [hull.id, glaze.id, sails.id].includes(id))).toBe(true);
    for (const excluded of [clay, hidden, held]) {
      expect(ids).not.toContain(excluded.id);
      expect(renderContextPack(after)).not.toContain(excluded.content);
    }
  });

  it("counts served recap text against a tight render budget", async () => {
    const { memory } = await fixture();
    const tight = 240;
    const pack = await assemble(memory, recap, undefined, tight);
    expect(pack.entries.length).toBeGreaterThan(0);
    expect(pack.totalEstimatedTokens).toBeLessThanOrEqual(tight);
    expect(Math.ceil(renderContextPack(pack).length / 4)).toBeLessThanOrEqual(tight);
  });

  it("direct recall preserves exact mode and positive score floors", async () => {
    const { memory } = await fixture();
    const query = (retrieval: object) => memory.search({ text: recap, scopes: ["workspace"], workspaceId, ownerId, retrieval });
    expect(await query({ sessionSummaries: true, mode: "exact" })).toHaveLength(0);
    expect(await query({ sessionSummaries: true, mode: "keyword", minScore: 0.01 })).toHaveLength(0);
    expect((await query({ mode: "keyword", sessionSummaries: true })).length).toBeGreaterThan(0);
    // TEST-MOVE toward withheld: the same recap from a caller that names no owner gets no recap row.
    expect(await memory.search({ text: recap, scopes: ["workspace"], workspaceId, retrieval: { mode: "keyword", sessionSummaries: true } })).toHaveLength(0);
  });

  it("requires an unambiguous active source stream for a current-session recap", async () => {
    const { memory, clay, glaze, sails, hull } = await fixture();
    const current = (sessionId?: string) => memory.search({ text: "Recap this session", scopes: ["workspace"], workspaceId, ownerId,
      ...(sessionId ? { sessionId } : {}), retrieval: { sessionSummaries: true } });
    for (const id of [undefined, "today", "morning"]) expect(await current(id)).toHaveLength(0);
    await memory.delete(sails.id);
    await memory.delete(hull.id);
    expect((await current("morning")).map(row => row.record.id)).toEqual([clay.id, glaze.id]);
  });

  it("uses an empty slot for an unrepresented stream before adding a second turn from a lexical hit's stream", async () => {
    const { memory, glaze, hull } = await fixture();
    // Give only the closing turn of the lexically first stream a positive match.
    await memory.delete(glaze.id);
    const positive = await memory.put({ ...glaze, content: "Overall cobalt glaze vitrified." });
    const hits = await memory.search({ text: "What did we talk about overall?", scopes: ["workspace"], workspaceId, ownerId, limit: 2,
      retrieval: { mode: "keyword", sessionSummaries: true } });
    expect(hits.map(row => row.record.id)).toEqual([positive.id, hull.id]);
  });

  it("direct recall ignores inherited and accessor switches", async () => {
    const { memory } = await fixture();
    const query = (retrieval: object) => memory.search({ text: recap, scopes: ["workspace"], workspaceId, ownerId, retrieval });
    const get = vi.fn(() => { throw new Error("unexpected policy getter"); });
    for (const disabled of [Object.create({ sessionSummaries: true }), Object.defineProperty({}, "sessionSummaries", { enumerable: true, get })]) {
      expect(await query(disabled)).toHaveLength(0);
    }
    expect(get).not.toHaveBeenCalled();
  });
});
