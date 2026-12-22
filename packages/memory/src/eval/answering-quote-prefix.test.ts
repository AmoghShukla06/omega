/**
 * Rendered-prefix quotes: the eval answerer renders each record as `(stamp) Speaker: text`, with an optional
 * `[dates: ...]` bracket or `event-time: ... |` field. A quote that carries that decoration around the record's
 * raw text must be accepted by escalateRefusal and by the passage recheck; a quote made only of decoration, or
 * one that spans two records, a header, or a computed line, must still be rejected.
 *
 * A scripted model stands in. R1-R9 fail on a build without the fix; G1-G8 and G10 pass on both. Each R first
 * asserts that its decoration is present in the prompt the model was shown, so a render without it cannot pass
 * vacuously.
 */
import { describe, expect, it } from "vitest";
import { CITED_RECHECK_PROMPT } from "../memory-cited-recheck.js";
import { answerQuestion, answerQuestionWithSourcePassages, buildAnswerPrompt, type AnswerContextOptions } from "./answering.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

const REFUSAL = "no information available.";
const item = (id: string, text: string, extra: Partial<MemoryEvalCorpusItem> = {}): MemoryEvalCorpusItem => ({ id, sessionId: id, text, ...extra });
const question: MemoryEvalQuestion = { id: "q1", text: "Who adopted Max, and where does Dana live?", goldAnswer: "Caroline", questionType: "single-hop", evidenceIds: ["gold"] };
const filler = (): MemoryEvalCorpusItem[] => [item("a", "Dana likes green tea."), item("b", "Dana repainted the fence.")];

interface Scripted extends JudgeModel {
  readonly prompts: string[];
}
/** Answers `pass1` to the first call and a cited-recheck reply quoting `quote` to every cited-recheck prompt. */
function scripted(quote: string | ((recheckPrompt: string) => string), answer = "Caroline"): Scripted {
  const prompts: string[] = [];
  return {
    id: "scripted",
    prompts,
    complete: async ({ prompt }) => {
      prompts.push(prompt);
      if (!prompt.startsWith(CITED_RECHECK_PROMPT)) return REFUSAL;
      const q = typeof quote === "function" ? quote(prompt) : quote;
      return `<quote>${q}</quote>\nAnswer: ${answer}`;
    }
  };
}
const escalating = (extra: Record<string, unknown>): AnswerContextOptions =>
  ({ contextK: 2, escalateBeforeRefuse: true, typedResolutionBeforeRefusal: false, ...extra }) as AnswerContextOptions;

/** Gold at rank 3, so it is new in the wide window. */
async function escalate(gold: MemoryEvalCorpusItem, options: AnswerContextOptions, quote: string | ((prompt: string) => string), extra: MemoryEvalCorpusItem[] = [], answer = "Caroline") {
  const corpus = [...filler(), gold, ...extra];
  const model = scripted(quote, answer);
  const attempt = await answerQuestion(model, question, corpus.map((entry) => entry.id), corpus, options);
  return { model, attempt };
}
const recheckPrompt = (model: Scripted): string => model.prompts[1] ?? "";
const lineWith = (model: Scripted, needle: string): string => recheckPrompt(model).split("\n").find((l) => l.includes(needle)) ?? "";

const MAX = "I adopted Max in May.";
const accepted = (attempt: Awaited<ReturnType<typeof escalate>>["attempt"], expected = "Caroline"): void => {
  expect(attempt.answer).toBe(expected);
  expect(attempt.escalation).toMatchObject({ converted: true, quotedNewIds: 1 });
};
const rejected = (attempt: Awaited<ReturnType<typeof escalate>>["attempt"], kept: string): void => {
  expect(attempt.answer).toBe(REFUSAL);
  expect(attempt.escalation).toMatchObject({ converted: false, kept });
};

describe("escalateBeforeRefuse accepts a quote carrying the rendered prefix", () => {
  it("R1 stamp only", async () => {
    const gold = item("gold", "Dana lives in Lisbon.", { timestamp: "2023-05-08" });
    const quote = "(2023-05-08) Dana lives in Lisbon.";
    const { model, attempt } = await escalate(gold, escalating({}), quote, [], "Lisbon");
    expect(recheckPrompt(model)).toContain(quote);
    accepted(attempt, "Lisbon");
  });

  it("R2 speaker label", async () => {
    const gold = item("gold", MAX, { speaker: "Caroline" });
    const { model, attempt } = await escalate(gold, escalating({ speakerAttribution: true }), `Caroline: ${MAX}`);
    expect(recheckPrompt(model)).toContain(`Caroline: ${MAX}`);
    accepted(attempt);
  });

  it("R3 stamp and speaker label", async () => {
    const gold = item("gold", MAX, { speaker: "Caroline", timestamp: "2023-05-08" });
    const quote = `(2023-05-08) Caroline: ${MAX}`;
    const { model, attempt } = await escalate(gold, escalating({ speakerAttribution: true }), quote);
    expect(recheckPrompt(model)).toContain(quote);
    accepted(attempt);
  });

  it("R4 session-grouped label, stamp suppressed by the header date", async () => {
    const gold = item("gold", MAX, { speaker: "Caroline", sessionId: "s-gold", timestamp: "2023-05-08" });
    const { model, attempt } = await escalate(gold, escalating({ sessionGroupedContext: true }), `Caroline: ${MAX}`);
    expect(recheckPrompt(model)).toMatch(/Session \d+ — 2023-05-08/);
    expect(recheckPrompt(model)).not.toContain("(2023-05-08) Caroline:");
    expect(recheckPrompt(model)).toContain(`Caroline: ${MAX}`);
    accepted(attempt);
  });

  it("R5 session-grouped User label", async () => {
    const gold = item("gold", MAX, { speaker: "user", sessionId: "s-gold" });
    const { model, attempt } = await escalate(gold, escalating({ sessionGroupedContext: true }), `User: ${MAX}`, [], "Max");
    expect(recheckPrompt(model)).toContain(`User: ${MAX}`);
    accepted(attempt, "Max");
  });

  it("R6 inline [dates: ...] bracket", async () => {
    const gold = item("gold", "I adopted Max two years ago.", { timestamp: "2023-05-08" });
    // memory-cited-recheck intentionally strips derived [dates: ...] annotations; quoting the stamp + text converts,
    // while quoting the stripped [dates: ...] suffix is refused as quote-not-in-context.
    const { model, attempt } = await escalate(gold, escalating({ eventTimeResolution: "annotate" }), "(2023-05-08) I adopted Max two years ago.", [], "Max");
    const full = lineWith(model, "I adopted Max two years ago.");
    expect(full).toContain("[dates:");
    expect(full).toMatch(/^\(2023-05-08\) I adopted/);
    accepted(attempt, "Max");
    const withBracket = await escalate(
      gold,
      escalating({ eventTimeResolution: "annotate" }),
      (prompt) => prompt.split("\n").find((l) => l.includes("I adopted Max two years ago."))!,
      [],
      "Max"
    );
    rejected(withBracket.attempt, "quote-not-in-context");
  });

  it("R7 event-time field", async () => {
    const gold = item("gold", "I adopted Max two years ago.", { timestamp: "2023-05-08" });
    const quote = (prompt: string): string => prompt.split("\n").find((l) => l.includes("I adopted Max two years ago."))!;
    const { model, attempt } = await escalate(gold, escalating({ eventTimeResolution: "annotate", eventTimeLayout: "field" }), quote, [], "Max");
    const full = lineWith(model, "I adopted Max two years ago.");
    expect(full).toContain("event-time:");
    accepted(attempt, "Max");
  });
});

describe("the passage recheck accepts a quote carrying the rendered prefix", () => {
  const pack = { sourcePassagePack: true, anchors: [], admittedRaw: [], countTokens: (prompt: string) => prompt.length, maxPromptTokens: 100_000 };
  async function passage(gold: MemoryEvalCorpusItem, options: Record<string, unknown>, quote: string | ((prompt: string) => string), extra: MemoryEvalCorpusItem[] = [], q: MemoryEvalQuestion = question, answer = "Caroline") {
    const corpus = [gold, ...extra];
    const model = scripted(quote, answer);
    const attempt = await answerQuestionWithSourcePassages(model, q, corpus.map((entry) => entry.id), corpus, { contextK: 4, citedRecheck: true, typedResolutionBeforeRefusal: false, ...options } as AnswerContextOptions, pack);
    return { model, attempt };
  }

  it("R8 speaker label", async () => {
    const gold = item("gold", MAX, { speaker: "Caroline" });
    const { model, attempt } = await passage(gold, { speakerAttribution: true }, `Caroline: ${MAX}`);
    expect(recheckPrompt(model)).toContain(`Caroline: ${MAX}`);
    expect(attempt.citedRecheck).toMatchObject({ converted: true });
  });

  it("R9 stamp only", async () => {
    const gold = item("gold", "Dana lives in Lisbon.", { timestamp: "2023-05-08" });
    const quote = "(2023-05-08) Dana lives in Lisbon.";
    const { model, attempt } = await passage(gold, {}, quote, [], question, "Lisbon");
    expect(recheckPrompt(model)).toContain(quote);
    expect(attempt.citedRecheck).toMatchObject({ converted: true });
  });

  it("G8 the full offset-bearing line is still rejected", async () => {
    const gold = item("gold", "I adopted Max yesterday.", { timestamp: "2023-05-08" });
    const dated: MemoryEvalQuestion = { ...question, text: "When did Caroline adopt Max?", questionType: "temporal" };
    const options = { eventTimeResolution: "annotate", questionEventOffset: true, referenceDate: "2023/05/10" };
    const { model, attempt } = await passage(gold, options, (prompt) => prompt.split("\n").find((l) => l.includes("I adopted Max yesterday."))!, [], dated);
    const full = lineWith(model, "I adopted Max yesterday.");
    expect(full).toContain("[dates:");
    expect(full).toContain("[question offset:");
    expect(attempt.citedRecheck).toMatchObject({ converted: false, kept: "quote-not-in-context" });
  });
});

describe("guards: decoration alone, or a span across records, is still rejected", () => {
  it("G1 the prefix alone", async () => {
    const gold = item("gold", MAX, { speaker: "Caroline" });
    const { attempt } = await escalate(gold, escalating({ speakerAttribution: true }), "Caroline:");
    rejected(attempt, "quote-not-in-record");
  });

  it("G2 the stamp alone", async () => {
    const gold = item("gold", MAX, { timestamp: "2023-05-08" });
    const { attempt } = await escalate(gold, escalating({}), "(2023-05-08)", [], "2023-05-08");
    rejected(attempt, "quote-not-in-record");
  });

  it("G3 the [dates: ...] bracket alone", async () => {
    const gold = item("gold", "I adopted Max two years ago.", { timestamp: "2023-05-08" });
    const { model, attempt } = await escalate(gold, escalating({ eventTimeResolution: "annotate" }), (prompt) => /\[dates:[^\]]*\]/.exec(prompt)![0]);
    expect(recheckPrompt(model)).toContain("[dates:");
    rejected(attempt, "quote-not-in-context");
  });

  it("G4 a quote spanning two adjacent record lines", async () => {
    const gold = item("gold", MAX, { timestamp: "2023-05-08" });
    const next = item("next", "Dana lives in Lisbon.", { timestamp: "2023-05-09" });
    const { model, attempt } = await escalate(gold, escalating({}), `${MAX} (2023-05-09) Dana lives`, [next]);
    expect(recheckPrompt(model)).toContain(`${MAX}\n(2023-05-09) Dana lives`);
    rejected(attempt, "quote-not-in-context");
  });

  it("G5 a session header plus the turn under it", async () => {
    const gold = item("gold", MAX, { speaker: "Caroline", sessionId: "s-gold", timestamp: "2023-05-08" });
    const { model, attempt } = await escalate(gold, escalating({ sessionGroupedContext: true }), (prompt) => {
      const header = /Session \d+ — 2023-05-08/.exec(prompt)![0];
      return `${header} Caroline: I adopted Max`;
    });
    expect(recheckPrompt(model)).toMatch(/Session \d+ — 2023-05-08/);
    rejected(attempt, "quote-not-in-context");
  });

  it("G6 the wrong speaker", async () => {
    const gold = item("gold", "painted a sunrise", { speaker: "Melanie" });
    const { attempt } = await escalate(gold, escalating({ speakerAttribution: true }), "Caroline: painted a sunrise");
    rejected(attempt, "quote-not-in-context");
  });

  it("G7 text that already starts with the label converts", async () => {
    const gold = item("gold", `Caroline: ${MAX}`, { speaker: "Caroline" });
    const { attempt } = await escalate(gold, escalating({ speakerAttribution: true }), "Caroline: I adopted Max");
    accepted(attempt);
  });

  it("G10 the public prompt keys are unchanged by the capture", () => {
    const corpus = [item("gold", MAX, { speaker: "Caroline", timestamp: "2023-05-08" })];
    const built = buildAnswerPrompt(question, ["gold"], corpus, { contextK: 1, speakerAttribution: true, eventTimeResolution: "annotate" } as AnswerContextOptions);
    expect(Object.keys(built)).toEqual(["prompt", "contextIds", "contextK", "finalAnswerLine", "speakerAttribution"]);
  });
});
