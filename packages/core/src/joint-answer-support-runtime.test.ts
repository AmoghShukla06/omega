import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createOmega } from "./framework.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, MemoryQuery, MemoryRetrievalPolicy, ModelRequest } from "./types.js";

// The runtime path only: createOmega + app.run, with jointAnswerSupport reachable from the agent spec alone.
const timestamp = "2026-01-01T00:00:00.000Z";
const contents = ["Caroline researched adoption agencies.", "Melanie went camping."];
const splitQuestion = "Who went camping, Caroline or Melanie?";
const EVIDENCE = "answerPolicyGate: evidence";
const GROUNDED = "answerPolicyGate: grounded-no-support";
const arm = { answerFromRecalledEvidence: true, answerTimeSelection: false } as const;
const policy = (value: object) => value as MemoryRetrievalPolicy;

const clock = vi.hoisted(() => ({ sequence: 0 }));
vi.mock("./id.js", () => ({ createId: (prefix: string) => `${prefix}_${clock.sequence++}`, nowIso: () => "2026-01-01T00:00:00.000Z" }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function harness() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(timestamp));
  const memory = new InMemoryMemoryStore({ embedder: null });
  const queries: MemoryQuery[] = [];
  vi.spyOn(memory, "search").mockImplementation(async (query) => {
    queries.push(query);
    return contents.map((content, index) => ({
      record: { id: `fixture-${index}`, scope: "user" as const, ownerId: "user", content, tags: [], importance: 1, createdAt: timestamp, updatedAt: timestamp },
      score: 1 - index / 10
    }));
  });
  const run = async (retrieval: MemoryRetrievalPolicy | undefined, extra: Partial<AgentSpec["memory"] & object> = {}) => {
    clock.sequence = 0;
    queries.length = 0;
    const requests: ModelRequest[] = [];
    const host = functionModel({ id: "host", respond: (request) => { requests.push(request); return "Melanie."; } });
    const agent: AgentSpec = { id: "joint-runtime", name: "Joint runtime", instructions: "Answer the question.", model: "host",
      memory: { enabled: true, scopes: ["user"], writeUserMessages: false, writeAssistantMessages: false,
        ...(retrieval === undefined ? {} : { retrieval }), ...extra } as AgentSpec["memory"] };
    const app = createOmega({ providers: [host], memory, agents: [agent], defaultAgent: agent.id });
    await app.run(splitQuestion, { userId: "user", sessionId: "session" });
    const prompt = requests[0]!.messages.filter((m) => m.role === "system").map((m) => JSON.stringify(m.content)).join("\n");
    return { prompt, queries: [...queries] };
  };
  return run;
}

describe("jointAnswerSupport reachable from agent.memory.retrieval", () => {
  it("RUNTIME_ON: own data true gives the joint evidence gate; omitted is grounded-no-support", async () => {
    const run = harness();
    const omitted = await run(policy({ ...arm }));
    expect(omitted.prompt).toContain(GROUNDED);
    expect(omitted.prompt).not.toContain(EVIDENCE);
    const on = await run(policy({ ...arm, jointAnswerSupport: true }));
    expect(on.prompt).toContain(EVIDENCE);
    expect(on.prompt).not.toContain(GROUNDED);
  });

  it("RUNTIME_OFF: false, absent, inherited and accessor are byte-identical to omitted; the getter never runs", async () => {
    const run = harness();
    const omitted = await run(policy({ ...arm }));
    expect((await run(policy({ ...arm, jointAnswerSupport: false }))).prompt).toBe(omitted.prompt);
    expect((await run(policy(Object.assign(Object.create({ jointAnswerSupport: true }) as object, arm)))).prompt).toBe(omitted.prompt);
    const getter = vi.fn(() => true);
    const accessor = Object.defineProperty({ ...arm }, "jointAnswerSupport", { enumerable: true, get: getter });
    expect((await run(policy(accessor))).prompt).toBe(omitted.prompt);
    expect(getter).not.toHaveBeenCalled();
  });

  it("RTL2: a retrieval holding only assembly keys keeps hybrid, gistRescue and limit 10", async () => {
    const run = harness();
    for (const retrieval of [{ jointAnswerSupport: true }, { answerFromRecalledEvidence: true, jointAnswerSupport: true }]) {
      const { queries } = await run(policy(retrieval));
      expect(queries).toHaveLength(1);
      expect(queries[0]!.retrieval).toMatchObject({ mode: "hybrid", gistRescue: true });
      expect(Object.hasOwn(queries[0]!.retrieval!, "jointAnswerSupport")).toBe(false);
      expect(queries[0]!.limit).toBe(12);
    }
  });

  it("STORE_QUERY: an explicit policy masks the key from the store query", async () => {
    const run = harness();
    const { queries } = await run(policy({ mode: "keyword", jointAnswerSupport: true }));
    expect(queries).toHaveLength(1);
    expect(JSON.stringify(queries[0])).not.toContain("jointAnswerSupport");
    expect(queries[0]!.retrieval).toMatchObject({ mode: "keyword" });
  });

  it("TOGETHER: with derivedNotes and preferenceAnswerContract, none reaches the store query", async () => {
    const run = harness();
    const { queries } = await run(policy({ mode: "keyword", jointAnswerSupport: true, derivedNotes: true, preferenceAnswerContract: true }));
    expect(queries).toHaveLength(1);
    for (const key of ["jointAnswerSupport", "derivedNotes", "preferenceAnswerContract"]) {
      expect(JSON.stringify(queries[0])).not.toContain(key);
      expect(Object.hasOwn(queries[0]!.retrieval ?? {}, key)).toBe(false);
    }
  });
});
