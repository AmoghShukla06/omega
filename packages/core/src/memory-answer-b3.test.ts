import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import { assembleContextPack, REASON_OVER_MEMORIES_LINE, RUNTIME_DEFAULT_RECALL } from "./contexts.js";
import { createOmega } from "./framework.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, MemoryRetrievalPolicy } from "./types.js";

const date1 = "2026-01-05T10:00:00.000Z", date2 = "2026-02-08T10:00:00.000Z";
const subjectId = JSON.stringify(["ridge-log", "participant", "vevi"]);
async function store() {
  const memory = new InMemoryMemoryStore({ embedder: null });
  const put = (place: string, date: string, priorTo?: string) => memory.put({
    scope: "workspace", workspaceId: "ridge", kind: "semantic", content: `Vevi lives in ${place}.`, tags: [], importance: 0.6,
    metadata: {
      source: { conversationId: "ridge-log", sessionId: date === date1 ? "first" : "second", speaker: "vevi", timestamp: date },
      fact: { version: "conversation-fact/v1", subjectId, subject: "Vevi", relation: "state:residence.city", object: place,
        event: false, negated: false, assertionStatus: "asserted", participants: [{ id: "vevi", name: "Vevi" }],
        validity: { version: "conversation-fact-validity/v1", basis: "source-reported", subjectKey: subjectId,
          attributeKey: "state:residence.city", valueKey: JSON.stringify([place.toLowerCase(), false]), validFrom: date,
          ...(priorTo ? { validTo: date2, supersededBy: priorTo, closureReason: "update" } : {}) } }
    }
  });
  const current = await put("Ollin", date2);
  await put("Tazra", date1, current.id);
  return memory;
}
async function assemble(memory: InMemoryMemoryStore, question: string, retrieval?: MemoryRetrievalPolicy) {
  const agent: AgentSpec = { id: "ridge-guide", name: "Ridge guide", instructions: "Answer from evidence.", model: "unused",
    memory: { enabled: true, scopes: ["workspace"], ...(retrieval ? { retrieval } : {}) } };
  return assembleContextPack({ memory, agent, context: { agent, sessionId: "ask", runId: "run", traceId: "trace", workspaceId: "ridge" },
    input: { input: question, workspaceId: "ridge" }, options: { currentDate: false } });
}

describe("B3 answer contract on synthetic two-session evidence", () => {
  it("reasons on a non-temporal lookup by default, and distinguishes missing support from a present answer", async () => {
    const memory = await store();
    const question = "Where does Vevi live?";
    const present = await assemble(memory, question);
    const routed = await assemble(memory, question, { reasonOverMemories: "question-type" });
    const off = await assemble(memory, question, { reasonOverMemories: false });
    expect(present.answerPolicy).toContain(REASON_OVER_MEMORIES_LINE);
    expect(routed.answerPolicy).not.toContain(REASON_OVER_MEMORIES_LINE);
    expect(off.answerPolicy).not.toContain(REASON_OVER_MEMORIES_LINE);
    expect(present.answerPolicy).toContain("answerPolicyGate: evidence");
    expect(renderContextPack(present)).toContain("Vevi lives in Ollin.");
    const absent = await assemble(memory, "Where does Zilta live?");
    const missing = "If the memories do not contain the answer, say exactly: not in memory.";
    // A hit on a shared word is not an answer. A positive subject gate is not entailment either.
    expect(absent.entries.length).toBeGreaterThan(0);
    expect(absent.answerPolicy).toContain("answerPolicyGate: grounded-no-support");
    // Supported evidence gets the partial-answer reply; grounded-no-support keeps the bare exact reply (lv7 r2).
    expect(present.answerPolicy).toContain("Answer the part the memories support and name the part they lack (\"I have X; your Y is not in memory.\"). If they support none of it, say exactly: not in memory.");
    expect(absent.answerPolicy).toContain(missing);
    for (const pack of [present, absent]) expect(pack.answerPolicy).not.toContain("no information available");
    expect(off.answerPolicy).not.toContain(missing);
  });

  it("delivers an answer or exact abstention through a scripted provider", async () => {
    // A deterministic consumer of the actual system message, not a model accuracy measurement.
    const memory = await store();
    const host = functionModel({ id: "bundle-test", respond: ({ messages }) => {
      const system = messages.filter((message) => message.role === "system").map((message) => JSON.stringify(message.content)).join("\n");
      if (system.includes("answerPolicyGate: grounded-no-support")) return /say exactly: ([^.]+)\./u.exec(system)?.[1] ?? "missing refusal";
      if (system.includes("answerPolicyGate: evidence")) return /source-reported-current[^\n]*?Vevi lives in ([A-Za-z]+)\./u.exec(system)?.[1] ?? "missing current fact";
      return "missing contract";
    } });
    const agent: AgentSpec = { id: "bundle-answer", name: "Bundle answer", model: host.id, instructions: "Use memory.",
      memory: { enabled: true, scopes: ["workspace"], writeUserMessages: false, writeAssistantMessages: false,
        retrieval: { ...RUNTIME_DEFAULT_RECALL, answerTimeSelection: false } } };
    const app = createOmega({ providers: [host], memory, agents: [agent], defaultAgent: agent.id });
    for (const [question, expected] of [["Where does Vevi live?", "Ollin"], ["Where does Zilta live?", "not in memory"]] as const) {
      const response = await app.run(question, { workspaceId: "ridge" });
      expect(response.content).toEqual(expected);
    }
    expect(host.calls).toBe(2);
  });

  it("exposes both admitted dated ledger states and the rule for using them", async () => {
    const memory = await store();
    const pack = await assemble(memory, "Where has Vevi lived?");
    const rendered = renderContextPack(pack);
    expect(rendered).toContain(`previous-reported valid-from=${date1} valid-to=${date2}`);
    expect(rendered).toContain(`source-reported-current valid-from=${date2}`);
    expect(rendered).toContain("Vevi lives in Ollin.");
    expect(rendered).toContain("Vevi lives in Tazra.");
    expect(pack.answerPolicy).toContain("use the value valid at the time asked");
    expect(new Set(pack.entries.map(({ record }) => record.id)).size).toBe(2);
  });
});
