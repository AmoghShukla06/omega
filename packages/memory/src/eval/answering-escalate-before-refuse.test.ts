/**
 * escalateBeforeRefuse: when the answer is still a refusal after every other step, one more cited recheck
 * runs over a window twice as wide, taken from the same ranked ids. A quote is accepted only when it is
 * also in the raw text of a record the wider window carried; that record's own rendered stamp, speaker
 * label and event-time decoration around such a span are ignored (see answering-quote-prefix.test.ts).
 *
 * A scripted model stands in, so the only variable is the code under test. Cases that read the
 * `escalation` record or count the extra call fail on a build without the option; the rest are guards
 * that must pass on both.
 */
import { describe, expect, it, vi } from "vitest";
import { CITED_RECHECK_PROMPT } from "../memory-cited-recheck.js";
import { answerQuestion, answerQuestionWithSourcePassages, type AnswerContextOptions } from "./answering.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

/** The answer budget the mocked planner puts on every plan; `undefined` leaves the real plan alone. */
const injected = vi.hoisted(() => ({ answerBudget: undefined as unknown }));

vi.mock("../strategy/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../strategy/index.js")>();
  return {
    ...actual,
    planMemoryRetrieval: (...args: Parameters<typeof actual.planMemoryRetrieval>) => {
      if (injected.answerBudget === undefined) return actual.planMemoryRetrieval(...args);
      const plan = actual.planMemoryRetrieval(...args);
      return { ...plan, answerBudget: injected.answerBudget };
    }
  };
});

const REFUSAL = "no information available.";
const item = (id: string, text: string, timestamp?: string): MemoryEvalCorpusItem => ({ id, sessionId: id, text, ...(timestamp === undefined ? {} : { timestamp }) });
const corpus: readonly MemoryEvalCorpusItem[] = [
  item("a", "Dana likes green tea."),
  item("b", "Dana repainted the fence."),
  item("c", "Dana owns a bicycle."),
  item("gold", "Dana lives in Lisbon."),
  item("e", "Dana plays the cello."),
  item("f", "Dana reads on the train.")
];
const ranked = corpus.map((entry) => entry.id);
const question: MemoryEvalQuestion = { id: "q1", text: "Which city does Dana live in?", goldAnswer: "Lisbon", questionType: "single-hop", evidenceIds: ["gold"] };
const base: AnswerContextOptions = { contextK: 2 };
const QUOTE_GOLD = "<quote>Dana lives in Lisbon.</quote>\nAnswer: Lisbon";

interface Scripted extends JudgeModel {
  readonly prompts: string[];
}
/** Answers `pass1` to the first call and `recheck` to every cited-recheck prompt. */
function scripted(pass1: string, recheck: string): Scripted {
  const prompts: string[] = [];
  return {
    id: "scripted",
    prompts,
    complete: async ({ prompt }) => {
      prompts.push(prompt);
      return prompt.startsWith(CITED_RECHECK_PROMPT) ? recheck : pass1;
    }
  };
}
const withEscalation = (extra: Record<string, unknown> = {}): AnswerContextOptions => ({ ...base, escalateBeforeRefuse: true, ...extra } as AnswerContextOptions);

describe("escalateBeforeRefuse", () => {
  it("a1 converts a refusal when the wider window holds a verbatim quote, and records the window and the new id", async () => {
    const model = scripted(REFUSAL, QUOTE_GOLD);
    const attempt = await answerQuestion(model, question, ranked, corpus, withEscalation());
    expect(attempt.answer).toBe("Lisbon");
    expect(attempt.escalation).toEqual({ converted: true, windowK: 4, quotes: ["Dana lives in Lisbon."], quotedNewIds: 1 });
    expect(model.prompts).toHaveLength(2);
    expect(model.prompts[1]).toContain("Dana lives in Lisbon.");
    expect(attempt.contextK).toBe(2);
    expect(attempt.contextIds).toEqual(["a", "b"]);
  });

  it("a2 keeps the refusal when the second look says NONE", async () => {
    const model = scripted(REFUSAL, "NONE");
    const attempt = await answerQuestion(model, question, ranked, corpus, withEscalation());
    expect(attempt.answer).toBe(REFUSAL);
    expect(attempt.escalation).toEqual({ converted: false, windowK: 4, quotes: [], kept: "none", quotedNewIds: 0 });
    expect(model.prompts).toHaveLength(2);
  });

  it("a3 keeps the refusal when the quote is not in the wider block", async () => {
    const model = scripted(REFUSAL, "<quote>Dana lives in Paris.</quote>\nAnswer: Paris");
    const attempt = await answerQuestion(model, question, ranked, corpus, withEscalation());
    expect(attempt.answer).toBe(REFUSAL);
    expect(attempt.escalation).toEqual({ converted: false, windowK: 4, quotes: ["Dana lives in Paris."], kept: "quote-not-in-context", quotedNewIds: 0 });
  });

  it("a4 keeps the refusal when the quote is only in a computed pair line", async () => {
    const trips = [
      item("lisbon", "Ana: We booked the Lisbon trip.", "2023-03-02"),
      item("porto", "Ana: We booked the Porto trip.", "2023-04-10"),
      item("noise", "Ana: I repainted the fence.", "2023-03-20"),
      item("undated", "Ana: We booked the Madrid trip.")
    ];
    const pairQuestion: MemoryEvalQuestion = { id: "q2", text: "Which came first, the Porto trip or the Lisbon trip, and how many days earlier?", goldAnswer: "Lisbon", questionType: "temporal", evidenceIds: [] };
    const computed = "Lisbon trip 2023-03-02 precedes Porto trip 2023-04-10; 39 days";
    const model = scripted(REFUSAL, `<quote>${computed}</quote>\nAnswer: Lisbon and 39 days`);
    const options = { contextK: 2, questionEventPairs: true, escalateBeforeRefuse: true } as AnswerContextOptions;
    const attempt = await answerQuestion(model, pairQuestion, trips.map((entry) => entry.id), trips, options);
    expect(model.prompts[1]).toContain(computed);
    expect(attempt.answer).toBe(REFUSAL);
    expect(attempt.escalation).toEqual({ converted: false, windowK: 4, quotes: [computed], kept: "quote-not-in-record", quotedNewIds: 0 });
  });

  it("a5 makes no extra call for an answered question", async () => {
    const model = scripted("Lisbon", QUOTE_GOLD);
    const attempt = await answerQuestion(model, question, ranked, corpus, withEscalation());
    expect(attempt.answer).toBe("Lisbon");
    expect(model.prompts).toHaveLength(1);
    expect("escalation" in attempt).toBe(false);
  });

  it("a6 makes no call and writes no key when no ids lie beyond the window", async () => {
    const off = await answerQuestion(scripted(REFUSAL, QUOTE_GOLD), question, ranked.slice(0, 2), corpus, base);
    const model = scripted(REFUSAL, QUOTE_GOLD);
    const on = await answerQuestion(model, question, ranked.slice(0, 2), corpus, withEscalation());
    expect(model.prompts).toHaveLength(1);
    expect(on).toEqual(off);
    expect("escalation" in on).toBe(false);
  });

  it("a7 treats false, absent and inherited values as off, byte for byte", async () => {
    const reference = scripted(REFUSAL, QUOTE_GOLD);
    const omitted = await answerQuestion(reference, question, ranked, corpus, base);
    const inherited = Object.assign(Object.create({ escalateBeforeRefuse: true }) as Record<string, unknown>, base);
    for (const options of [{ ...base, escalateBeforeRefuse: false }, inherited] as AnswerContextOptions[]) {
      const model = scripted(REFUSAL, QUOTE_GOLD);
      const attempt = await answerQuestion(model, question, ranked, corpus, options);
      expect(attempt).toEqual(omitted);
      expect(Object.keys(attempt)).toEqual(Object.keys(omitted));
      expect(model.prompts).toEqual(reference.prompts);
    }
  });

  it("a7b never runs an accessor and treats it as off", async () => {
    const reference = scripted(REFUSAL, QUOTE_GOLD);
    const omitted = await answerQuestion(reference, question, ranked, corpus, base);
    let reads = 0;
    const accessor = { ...base } as Record<string, unknown>;
    Object.defineProperty(accessor, "escalateBeforeRefuse", { enumerable: true, get() { reads += 1; return true; } });
    const model = scripted(REFUSAL, QUOTE_GOLD);
    const attempt = await answerQuestion(model, question, ranked, corpus, accessor as AnswerContextOptions);
    expect(reads).toBe(0);
    expect(attempt).toEqual(omitted);
    expect(model.prompts).toEqual(reference.prompts);
  });

  it("a8 widens a plan-sized window: pass two covers twice the planned window", async () => {
    injected.answerBudget = 3;
    try {
      const model = scripted(REFUSAL, QUOTE_GOLD);
      const attempt = await answerQuestion(model, question, ranked, corpus, { contextK: 1, answerFromRecalledEvidence: true, escalateBeforeRefuse: true } as AnswerContextOptions);
      expect(attempt.contextK).toBe(3);
      expect(attempt.escalation).toMatchObject({ windowK: 6 });
      expect(model.prompts).toHaveLength(2);
    } finally {
      injected.answerBudget = undefined;
    }
  });

  it("a9 is inert under an active passage packer", async () => {
    const pack = { sourcePassagePack: true, anchors: [], admittedRaw: [], countTokens: (prompt: string) => prompt.length, maxPromptTokens: 100_000 };
    const model = scripted(REFUSAL, QUOTE_GOLD);
    const attempt = await answerQuestionWithSourcePassages(model, question, ranked, corpus, withEscalation(), pack);
    expect(attempt.answer).toBe(REFUSAL);
    expect("escalation" in attempt).toBe(false);
    expect(model.prompts).toHaveLength(1);
  });

  it("a10 runs after the cited recheck and only when it left a refusal", async () => {
    const converted = scripted(REFUSAL, QUOTE_GOLD);
    const first = await answerQuestion(converted, question, ["gold", ...ranked.filter((id) => id !== "gold")], corpus, withEscalation({ citedRecheck: true }));
    expect(first.answer).toBe("Lisbon");
    expect(first.citedRecheck?.converted).toBe(true);
    expect("escalation" in first).toBe(false);
    expect(converted.prompts).toHaveLength(2);
    const stands = scripted(REFUSAL, "NONE");
    const second = await answerQuestion(stands, question, ranked, corpus, withEscalation({ citedRecheck: true }));
    expect(second.citedRecheck?.converted).toBe(false);
    expect(second.escalation?.converted).toBe(false);
    expect(stands.prompts).toHaveLength(3);
  });
});
