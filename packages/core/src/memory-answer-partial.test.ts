import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { assembleContextPack } from "./contexts.js";
import { createOmega } from "./framework.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, MemoryRetrievalPolicy } from "./types.js";

/**
 * lv7 r2, item 3 (specific partial answers). When admitted evidence supports part of the live question, the
 * answer contract asks for the supported part and the specific missing part, with the exact phrase kept for that part
 * only; a zero-hit question keeps the compact exact reply. Contract text only: no model accuracy is measured here.
 */

const PARTIAL = "Answer the part the memories support and name the part they lack (\"I have X; your Y is not in memory.\"). If they support none of it, say exactly: not in memory.";
const BARE = "If the memories do not contain the answer, say exactly: not in memory.";
const ZERO_HIT = "If the question requires a remembered fact missing from the conversation, reply exactly: not in memory";

async function store() {
  const memory = new InMemoryMemoryStore({ embedder: null });
  for (const content of ["The traveller's name is Dana Whitfield.", "Dana Whitfield lives in Porto."]) {
    await memory.put({ scope: "workspace", workspaceId: "trip", content, tags: [], importance: 0.5 });
  }
  return memory;
}

async function assemble(memory: InMemoryMemoryStore, question: string, retrieval?: MemoryRetrievalPolicy) {
  const agent: AgentSpec = { id: "trip-guide", name: "Trip guide", instructions: "Answer from memory.", model: "unused",
    memory: { enabled: true, scopes: ["workspace"], ...(retrieval ? { retrieval } : {}) } };
  return assembleContextPack({ memory, agent, context: { agent, sessionId: "ask", runId: "run", traceId: "trace", workspaceId: "trip" },
    input: { input: question, workspaceId: "trip" }, options: { currentDate: false } });
}

describe("specific partial answers in the memory answer contract", () => {
  it("asks for the supported part and the named missing part when evidence supports the question", async () => {
    const pack = await assemble(await store(), "What is Dana Whitfield's name and blood type?");
    expect(pack.answerPolicy).toContain("answerPolicyGate: evidence");
    expect(pack.answerPolicy).toContain(PARTIAL);
    expect(pack.answerPolicy).not.toContain(BARE);
    expect(pack.answerPolicy).not.toContain("no information available");
  });

  it("keeps the compact exact reply when nothing is recalled", async () => {
    const pack = await assemble(new InMemoryMemoryStore({ embedder: null }), "What is my blood type?");
    expect(pack.entries).toHaveLength(0);
    expect(pack.answerPolicy).toBe(ZERO_HIT);
  });

  it("keeps the bare exact reply when recall holds nothing about the question's subject", async () => {
    const pack = await assemble(await store(), "Where does Zilta Moreno live?");
    expect(pack.answerPolicy).toContain("answerPolicyGate: grounded-no-support");
    expect(pack.answerPolicy).toContain(BARE);
    expect(pack.answerPolicy).not.toContain("name the part they lack");
  });

  it("adds no partial line when reasonOverMemories is off", async () => {
    const pack = await assemble(await store(), "What is Dana Whitfield's name and blood type?", { reasonOverMemories: false });
    expect(pack.answerPolicy ?? "").not.toContain("name the part they lack");
  });

  it("passes each case its contract through the runtime (scripted model)", async () => {
    const memory = await store();
    const seen: string[] = [];
    const host = functionModel({ id: "partial-host", respond: ({ messages }) => {
      const system = messages.filter((message) => message.role === "system").map((message) => String(message.content)).join("\n");
      if (system.includes(PARTIAL)) {
        seen.push("partial");
        const name = /name is ([A-Z][a-z]+ [A-Z][a-z]+)\./u.exec(system)?.[1] ?? "missing name";
        return `I have your name, ${name}; your blood type is not in memory.`;
      }
      if (system.includes(ZERO_HIT)) { seen.push("zero-hit"); return "not in memory"; }
      seen.push("other");
      return "missing contract";
    } });
    const agent: AgentSpec = { id: "partial-answer", name: "Partial answer", model: host.id, instructions: "Use memory.",
      memory: { enabled: true, scopes: ["workspace"], writeUserMessages: false, writeAssistantMessages: false } };
    const app = createOmega({ providers: [host], memory, agents: [agent], defaultAgent: agent.id });
    const partial = await app.run("What is Dana Whitfield's name and blood type?", { workspaceId: "trip" });
    const empty = await app.run("What is my blood type?", { workspaceId: "empty" });
    expect(partial.content).toBe("I have your name, Dana Whitfield; your blood type is not in memory.");
    expect(empty.content).toBe("not in memory");
    expect(seen.filter((entry) => entry !== "other")).toEqual(["partial", "zero-hit"]);
  });
});
