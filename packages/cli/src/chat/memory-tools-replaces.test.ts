// (Console memory step 10): omega chat's `remember` stores a correction. `recall` answers the ids of the facts it
// found; `remember` with `replaces` (ids of the user's own facts) writes the newer fact with `metadata.supersedes`, the link
// Core's memory_remember and the run memory PATCH write, so the older fact stays stored, recall serves the newer one, and
// the records view marks the older one replaced. An id that is not the user's own fact in this project is refused and
// nothing is stored. Evidence class: deterministic fixtures, the real chat tools on an in-memory store. Synthetic data only.
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { createChatMemoryTools } from "./memory-tools.js";

const deps = (memory: InMemoryMemoryStore, userId = "dana") => ({ memory, workspaceId: "ws-demo", agentId: "omega-chat", userId, sessionId: "sess-d1" });
/** The tools read no field of the execution context. */
const NO_CONTEXT = {} as unknown as Parameters<ReturnType<typeof createChatMemoryTools>[number]["execute"]>[1];
const tool = (memory: InMemoryMemoryStore, name: string, userId?: string) => createChatMemoryTools(deps(memory, userId)).find((item) => item.name === name)!;

describe("chat remember: a correction replaces the older fact", () => {
  it("recall answers each fact's id; remember with replaces stores the link; both facts stay stored and recall serves the newer", async () => {
    const memory = new InMemoryMemoryStore();
    await tool(memory, "remember").execute({ fact: "Dana lives in Lisbon." }, NO_CONTEXT);
    const found = (await tool(memory, "recall").execute({ query: "Where does Dana live? Lisbon" }, NO_CONTEXT)) as { memories: string[]; ids?: string[] };
    expect(found.memories).toEqual(["Dana lives in Lisbon."]);
    const lisbon = (await memory.list()).find((record) => record.content === "Dana lives in Lisbon.")!;
    expect(found.ids).toEqual([lisbon.id]);
    const corrected = (await tool(memory, "remember").execute({ fact: "Dana moved to Porto.", replaces: [lisbon.id] }, NO_CONTEXT)) as Record<string, unknown>;
    expect(corrected).toMatchObject({ ok: true, remembered: "Dana moved to Porto.", replaced: [lisbon.id] });
    const porto = (await memory.list()).find((record) => record.content === "Dana moved to Porto.")!;
    expect(porto.metadata).toMatchObject({ supersedes: [lisbon.id] });
    expect((await memory.list()).map((record) => record.content).sort()).toEqual(["Dana lives in Lisbon.", "Dana moved to Porto."]);
    const after = (await tool(memory, "recall").execute({ query: "Where does Dana live? Lisbon Porto" }, NO_CONTEXT)) as { memories: string[] };
    expect(after.memories).toEqual(["Dana moved to Porto."]);
  });

  it("refuses an id that is not the user's own fact (absent, or another user's) with the MEMORY_ envelope, and stores nothing", async () => {
    const memory = new InMemoryMemoryStore();
    await tool(memory, "remember", "erin").execute({ fact: "Erin lives in Faro." }, NO_CONTEXT);
    const erinFact = (await memory.list())[0]!;
    for (const replaces of [["mem_absent"], [erinFact.id]]) {
      const refused = (await tool(memory, "remember").execute({ fact: "Dana moved to Porto.", replaces }, NO_CONTEXT)) as Record<string, unknown>;
      expect(refused).toMatchObject({ ok: false, refusal: { kind: "input", code: "MEMORY_REPLACES_NOT_FOUND" } });
      const refusal = refused.refusal as { cause: string; next: string };
      expect(refusal.cause).toBe("A replaces id names no fact of this user in project memory, so nothing was stored.");
      expect(refusal.next).toBe("Call recall for the fact's id, then remember again with that id in replaces.");
      expect(JSON.stringify(refused)).not.toContain(erinFact.id);
    }
    expect((await memory.list()).map((record) => record.content)).toEqual(["Erin lives in Faro."]);
  });

  it("declares replaces as an optional list of ids; a remember without it stores no link", async () => {
    const memory = new InMemoryMemoryStore();
    const remember = tool(memory, "remember");
    const schema = remember.inputSchema as { properties: Record<string, unknown>; required: string[] };
    expect(schema.properties.replaces).toMatchObject({ type: "array", items: { type: "string" } });
    expect(schema.required).toEqual(["fact"]);
    await remember.execute({ fact: "Dana likes tea." }, NO_CONTEXT);
    expect((await memory.list())[0]!.metadata).not.toHaveProperty("supersedes");
  });
});
