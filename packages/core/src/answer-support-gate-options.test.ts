import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import { assembleContextPack, type ContextAssemblyOptions } from "./contexts.js";
import type { AgentSpec, JsonObject, RuntimeContext } from "./types.js";

// three default-off options on the answer subject support gate. Synthetic memories only; contract text only.
const clock = vi.hoisted(() => ({ sequence: 0 }));
vi.mock("./id.js", () => ({ createId: (prefix: string) => `${prefix}_${clock.sequence++}`, nowIso: () => "2026-01-01T00:00:00.000Z" }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const PARTIAL = "Answer the part the memories support and name the part they lack (\"I have X; your Y is not in memory.\"). If they support none of it, say exactly: not in memory.";
const spec: AgentSpec = { id: "gate-options", name: "Gate options", instructions: "Answer the live question.", model: "capture",
  memory: { enabled: true, scopes: ["user"], topK: 3, writeUserMessages: false, writeAssistantMessages: false } };
const context: RuntimeContext = { runId: "run", traceId: "trace", agent: spec, sessionId: "session", userId: "ari" };
const on = { answerFromRecalledEvidence: true, currentDate: false } as const;
type Memory = { readonly content: string; readonly metadata?: JsonObject };

async function assemble(question: string, memories: readonly Memory[], extra: object = {}) {
  clock.sequence = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  const memory = new InMemoryMemoryStore({ embedder: null });
  const hits = [];
  for (const [index, item] of memories.entries()) {
    const record = await memory.put({ scope: "user", ownerId: "ari", content: item.content, importance: 0.8, tags: [], ...(item.metadata ? { metadata: item.metadata } : {}) });
    hits.push({ record, score: 1 - index / 10, reason: "fixture recall" });
  }
  vi.spyOn(memory, "search").mockResolvedValue(hits);
  // Keep the extra keys' descriptors and prototype: an accessor stays an accessor and an inherited key stays inherited.
  const options = Object.defineProperties(Object.assign(Object.create(Object.getPrototypeOf(extra) as object | null) as object, on),
    Object.getOwnPropertyDescriptors(extra)) as ContextAssemblyOptions;
  return assembleContextPack({ memory, agent: spec, context, input: { input: question, userId: "ari" }, options });
}
const gateOf = (policy: string | undefined) => /answerPolicyGate: ([a-z-]+)/u.exec(policy ?? "")?.[1];
// Record ids are random per store; the clock mock sets everything else in the rendered pack.
const text = (pack: Awaited<ReturnType<typeof assembleContextPack>>) => renderContextPack(pack).replace(/mem_[0-9a-f-]{36}/gu, "mem_ID");
const said = (speaker: string, timestamp: string): JsonObject => ({ source: { speaker, timestamp } });

describe("answerSupportCalendarWeak", () => {
  const memories = [{ content: "Morgan visited the aquarium." }];
  it("CAL_RED: a month name beside a supported name does not force grounded-no-support", async () => {
    expect(gateOf((await assemble("What did Morgan do in March?", memories)).answerPolicy)).toBe("grounded-no-support");
    expect(gateOf((await assemble("What did Morgan do in March?", memories, { answerSupportCalendarWeak: true })).answerPolicy)).toBe("evidence");
  });
  it("CAL_RED_JOINT: with jointAnswerSupport the remaining anchors may spread over records", async () => {
    const two = [{ content: "Morgan booked the hall." }, { content: "Ari brought the cake." }];
    const options = { jointAnswerSupport: true };
    expect(gateOf((await assemble("Did Morgan and Ari meet on Saturday?", two, options)).answerPolicy)).toBe("grounded-no-support");
    expect(gateOf((await assemble("Did Morgan and Ari meet on Saturday?", two, { ...options, answerSupportCalendarWeak: true })).answerPolicy)).toBe("evidence");
  });
  it("CAL_GUARD: a missing name and a calendar-led title still route to grounded-no-support", async () => {
    for (const question of ["What did Zilta do in March?", "Who won March Madness?"]) {
      expect(gateOf((await assemble(question, memories, { answerSupportCalendarWeak: true })).answerPolicy), question).toBe("grounded-no-support");
    }
  });
});

describe("answerSupportRenderedRows", () => {
  it("ROWS_RED_SPEAKER: a name rendered as the row's speaker label supports the question", async () => {
    const memories = [{ content: "I adopted a beagle.", metadata: said("Morgan", "2023-05-02T10:00:00.000Z") }];
    const off = await assemble("What pet did Morgan adopt?", memories);
    expect(renderContextPack(off)).toContain('speaker="Morgan"');
    expect(gateOf(off.answerPolicy)).toBe("grounded-no-support");
    expect(gateOf((await assemble("What pet did Morgan adopt?", memories, { answerSupportRenderedRows: true })).answerPolicy)).toBe("evidence");
  });
  it("ROWS_RED_DATES: a year from the rendered [dates: ...] note is a weak cue", async () => {
    const memories = [{ content: "We relocated two years ago.", metadata: said("Ari", "2023-05-02T10:00:00.000Z") }];
    const off = await assemble("What happened in 2021?", memories);
    expect(renderContextPack(off)).toContain("[dates:");
    expect(renderContextPack(off)).toContain("2021");
    expect(gateOf(off.answerPolicy)).toBe("grounded-no-support");
    expect(gateOf((await assemble("What happened in 2021?", memories, { answerSupportRenderedRows: true })).answerPolicy)).toBe("evidence");
  });
  it("ROWS_GUARD: label keys are not words of the row, and a missing name still fails", async () => {
    const memories = [{ content: "I adopted a beagle.", metadata: said("Morgan", "2023-05-02T10:00:00.000Z") }];
    for (const question of ["What pet did Zilta adopt?", "What was said by the speaker?"]) {
      expect(gateOf((await assemble(question, memories, { answerSupportRenderedRows: true })).answerPolicy), question).toBe("grounded-no-support");
    }
  });
});

describe("imperativePartialAnswer", () => {
  const memories = [{ content: "Morgan studied physics in London." }];
  it("IMP_RED: an imperative turn that passes the gate gets the partial-answer line", async () => {
    for (const turn of ["List the places Morgan studied.", "Tell me where Morgan studied.", "summarize what Morgan studied.", "explain what Morgan studied."]) {
      const off = await assemble(turn, memories);
      expect(gateOf(off.answerPolicy), turn).toBe("evidence");
      expect(off.answerPolicy, turn).not.toContain(PARTIAL);
      expect(off.answerPolicy, turn).toContain("say exactly: no information available.");
      const pack = await assemble(turn, memories, { imperativePartialAnswer: true });
      expect(pack.answerPolicy, turn).toContain(PARTIAL);
      expect(pack.answerPolicy, turn).not.toContain("no information available");
    }
  });
  it("IMP_GUARD: a failing imperative turn, a non-listed verb and a question keep their bytes", async () => {
    for (const turn of ["List the places Zilta studied.", "write what Morgan studied.", "Where did Morgan study?", "Listen to Morgan's playlist."]) {
      const off = text(await assemble(turn, memories));
      expect(text(await assemble(turn, memories, { imperativePartialAnswer: true })), turn).toBe(off);
    }
    expect(gateOf((await assemble("List the places Zilta studied.", memories, { imperativePartialAnswer: true })).answerPolicy)).toBe("grounded-no-support");
  });
});

describe("options off are byte-identical to BASE", () => {
  const fixtures: readonly (readonly [string, readonly Memory[]])[] = [
    ["What did Morgan do in March?", [{ content: "Morgan visited the aquarium." }]],
    ["Who won March Madness?", [{ content: "Morgan won the chess final in March." }]],
    ["What pet did Morgan adopt?", [{ content: "I adopted a beagle.", metadata: said("Morgan", "2023-05-02T10:00:00.000Z") }]],
    ["What happened in 2021?", [{ content: "We relocated two years ago.", metadata: said("Ari", "2023-05-02T10:00:00.000Z") }]],
    ["List the places Morgan studied.", [{ content: "Morgan studied physics in London." }]],
    ["Where did Morgan study?", [{ content: "Morgan studied physics in London." }]]
  ];
  const digest = async (extra: object) => {
    const out = [];
    for (const [question, memories] of fixtures) {
      const pack = await assemble(question, memories, extra);
      out.push({ gate: gateOf(pack.answerPolicy), text: text(pack) });
    }
    return createHash("sha256").update(JSON.stringify(out)).digest("hex");
  };
  it("OFF_BYTES: omitted options hash to the BASE value; own false, inherited and accessor values match omitted", async () => {
    const omitted = await digest({});
    // Re-pinned: recordTimes is off by default (no t= rows or t= legend in the pack).
    expect(omitted).toBe("1feb81323c6df801793a49489b83d2169914720eeebd25a2415696bcaa652777");
    for (const key of ["answerSupportCalendarWeak", "answerSupportRenderedRows", "imperativePartialAnswer"]) {
      expect(await digest({ [key]: false }), key).toBe(omitted);
      expect(await digest(Object.create({ [key]: true }) as object), key).toBe(omitted);
      expect(await digest(Object.defineProperty({}, key, { enumerable: true, get: () => true })), key).toBe(omitted);
    }
  });
});
