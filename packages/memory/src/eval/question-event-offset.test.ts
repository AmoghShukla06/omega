import { expect, it, vi } from "vitest";
import { answerQuestion, buildAnswerPrompt, type AnswerContextOptions } from "./answering.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

const q: MemoryEvalQuestion = { id: "q", text: "When did Ana visit Lisbon?", goldAnswer: "29 February 2024", questionType: "temporal", evidenceIds: ["visit"] };
function item(id: string, text: string, timestamp?: string): MemoryEvalCorpusItem {
  return { id, sessionId: id, text, ...(timestamp === undefined ? {} : { timestamp }) };
}
const corpus = [item("visit", "Ana: I visited Lisbon yesterday.", "2024-03-01T00:30:00+14:00"), item("note", "Ana: I packed my bag.", "2024-02-28"), item("excluded", "The excluded rehearsal is tomorrow.", "2024-02-01")];
const ranked = corpus.map(m => m.id);
const instruction = "Use only these memories. If unknown, say no information available.";
const base = { contextK: 2, eventTimeResolution: "annotate", instruction, referenceDate: "2024/03/04" } as const;
function active(options: AnswerContextOptions, enumerable = true): AnswerContextOptions {
  return Object.defineProperty({ ...options }, "questionEventOffset", { value: true, enumerable });
}
const leapOffset = ' [question offset: "yesterday" = -4 calendar days (before question date)]';

it("resolves source yesterday before computing days before the question across leap day", () => {
  const old = buildAnswerPrompt(q, ranked, corpus, base);
  const visit = '(2024-03-01T00:30:00+14:00) Ana: I visited Lisbon yesterday. [dates: "yesterday" = 29 February 2024]';
  expect(old.prompt).toBe([instruction, "Today's date for this question is 2024/03/04. Ground all relative time to it.", "", "Memories, oldest first:", "(2024-02-28) Ana: I packed my bag.", visit, "", `Question: ${q.text}`, "", "Answer:"].join("\n"));
  const built = buildAnswerPrompt(q, ranked, corpus, active(base));
  for (const result of [old, built]) {
    expect(result.contextIds).toEqual(["note", "visit"]);
    expect(result.contextK).toBe(2);
    expect(result.prompt).not.toContain("excluded rehearsal");
  }
  expect(built.prompt).toContain(visit + leapOffset);
  expect(built.prompt.match(/\[question offset:/g)).toHaveLength(1);
  const [first, header] = built.prompt.split("\n");
  expect(first).toBe(instruction);
  expect(header).not.toContain("Ground all relative time to it.");
  expect(header).toMatch(/question-relative.*question date/i);
  expect(header).toMatch(/source-relative.*own stamp/i);
  expect(header).toMatch(/offset dates the phrase, not whether anything happened/i);
});

it("labels exact future and same-day phrase offsets without inventing a point date", () => {
  const plan = item("plan", "Ana: I plan to rehearse tomorrow.", "9:26 am on 5 March, 2024");
  const booked = item("booked", "Bo: I booked the hall two days back.", "2024-03-06");
  const coarse = item("coarse", "Bo: I paid last month.", "2024-03-06");
  function render(items: MemoryEvalCorpusItem[], opts: AnswerContextOptions) {
    return buildAnswerPrompt(q, items.map(m => m.id), items, opts).prompt;
  }
  for (const eventTimeLayout of ["inline", "field"] as const) {
    const opts = { ...base, eventTimeLayout, contextK: 3, referenceDate: "2024/03/04 (Mon) 17:30" };
    const items = [plan, booked, coarse];
    const before = render(items, opts);
    const after = render(items, active(opts));
    for (const [memory, suffix] of [[plan, ' [question offset: "tomorrow" = +2 calendar days (after question date)]'], [booked, ' [question offset: "two days back" = 0 calendar days (same day as question date)]'], [coarse, ""]] as const) {
      const line = before.split("\n").find(l => l.includes(memory.text));
      expect(line).toBeDefined();
      expect(after.split("\n")).toContain(line + suffix);
    }
    expect(after).not.toMatch(/T00:00|midnight/i);
    function unchanged(source: MemoryEvalCorpusItem, options: AnswerContextOptions = opts) {
      expect(render([source], active(options)), source.text).toBe(render([source], options));
    }
    for (const phrase of ["last month", "last week", "last year", "two weeks ago", "for two days now", "the day after tomorrow", "about two days ago", "yesterday or tomorrow", "yesterday or Monday", "Yesterday, then yesterday", "1.5 days ago", "1/2 days ago", "two or three days ago", "twenty-two days ago"]) unchanged(item("m", `Ana: ${phrase}.`, "2024-03-01"));
    const { referenceDate: _, ...noDate } = opts;
    unchanged(plan, noDate);
    unchanged(item("m", plan.text));
    for (const bad of ["2024-03-01T00:00:00Zjunk", "2023-02-29", "1900-02-29", "2024/03/04 (Mon) 24:00", "2024-04-01T10:20+14:60", "0:30 pm on 8 May, 2023"]) {
      unchanged(plan, { ...opts, referenceDate: bad });
      unchanged(item("m", plan.text, bad));
    }
    for (const eventTimeResolution of ["off", "phrase-only"] as const) unchanged(plan, { ...opts, eventTimeResolution });
  }
});

it.each([
  ["numeric range suffix", "between 2 and 3 days ago"],
  ["fractional range crossing the question date", "between 1.5 and 3 days ago"],
  ["fractional range before the question date", "between 2.5 and 3 days ago"],
  ["compound range endpoint", "between one and a half and 3 days ago"],
  ["punctuated alternative", "yesterday, or Monday"],
  ["Unicode ellipsis alternative", "yesterday… or Monday"],
  ["ASCII ellipsis alternative", "yesterday... or Monday"],
])("qeo-range-suffix: leaves the prior prompt unchanged for a %s", (_name, phrase) => {
  const memories = [item("visit", `Ana: I visited Lisbon ${phrase}.`, "2024-03-06")];
  for (const eventTimeLayout of ["inline", "field"] as const) {
    const options = { ...base, eventTimeLayout };
    const prior = buildAnswerPrompt(q, ["visit"], memories, options);
    expect.soft(buildAnswerPrompt(q, ["visit"], memories, active(options)), eventTimeLayout).toStrictEqual(prior);
  }
});

it.each([
  ["qeo-range-endpoint-with-internal-and (temporal clause)", "I visited Lisbon between when Sam and Pat left and 3 days ago."],
  ["qeo-range-endpoint-with-internal-and (named event)", "I visited Lisbon between Mom and Dad’s anniversary and 3 days ago."],
  ["qeo-quoted-alternative (curly)", "I visited Lisbon “yesterday” or Monday."],
  ["qeo-quoted-alternative (straight)", "I visited Lisbon 'yesterday', or Monday."],
  ["qeo-quoted-alternative (reverse)", "I visited Lisbon Monday or “yesterday”."],
  ["qeo-parenthetical-range-endpoint", "I visited Lisbon between two (best estimate: 1.5) and 3 days ago."],
  ["qeo-parenthetical-range-endpoint (nested)", "I visited Lisbon between one and a half (estimate (source: Ana); uncertain) and 3 days ago."],
])("%s: ambiguous source keeps the prior prompt in both layouts", (_name, text) => {
  const memories = [item("visit", `Ana: ${text}`, "2024-03-06")];
  for (const eventTimeLayout of ["inline", "field"] as const) {
    const options = { ...base, eventTimeLayout };
    expect.soft(buildAnswerPrompt(q, ["visit"], memories, active(options)), eventTimeLayout)
      .toStrictEqual(buildAnswerPrompt(q, ["visit"], memories, options));
  }
});

it.each([
  "I chose between the two hotels (note: one was downtown) and yesterday booked the room.",
  "I decided between Rome and Paris and yesterday booked the train.",
  "I decided between two hotels and a villa and yesterday booked the room.",
])("qeo-unrelated-between: preserves the exact booking date in %s", text => {
  const memories = [item("visit", `Ana: ${text}`, "2024-03-06")];
  for (const eventTimeLayout of ["inline", "field"] as const) {
    const options = { ...base, eventTimeLayout };
    const prior = buildAnswerPrompt(q, ["visit"], memories, options);
    const sourceLine = prior.prompt.split("\n").find(line => line.includes(text))!;
    expect.soft(buildAnswerPrompt(q, ["visit"], memories, active(options)).prompt.split("\n"), eventTimeLayout)
      .toContain(sourceLine + ' [question offset: "yesterday" = +1 calendar day (after question date)]');
  }
});

it("qeo-quoted-date-before-clause-dash: distinguishes a prose clause from a possible date endpoint", () => {
  const exact = item("visit", "Ana: I visited Lisbon “yesterday”—it was beautiful.", "2024-03-06");
  for (const eventTimeLayout of ["inline", "field"] as const) {
    const options = { ...base, eventTimeLayout };
    const prior = buildAnswerPrompt(q, [exact.id], [exact], options);
    const sourceLine = prior.prompt.split("\n").find(line => line.includes(exact.text))!;
    expect.soft(buildAnswerPrompt(q, [exact.id], [exact], active(options)).prompt.split("\n"), eventTimeLayout)
      .toContain(sourceLine + ' [question offset: "yesterday" = +1 calendar day (after question date)]');
    for (const suffix of ["Monday", "or Monday", "the festival"]) {
      const range = item("visit", `Ana: I visited Lisbon “yesterday”—${suffix}.`, "2024-03-06");
      expect.soft(buildAnswerPrompt(q, [range.id], [range], active(options)), `${eventTimeLayout}: ${suffix}`)
        .toStrictEqual(buildAnswerPrompt(q, [range.id], [range], options));
    }
  }
});

async function recheckWithQuote(
  eventTimeLayout: "inline" | "field",
  quote: string,
  memories = corpus,
  answer = "29 February 2024",
) {
  const options = { ...base, eventTimeLayout, citedRecheck: true, typedResolutionBeforeRefusal: false };
  async function run(opts: AnswerContextOptions) {
    const prompts: string[] = [];
    const result = await answerQuestion({
      id: "stub-recheck",
      complete: async ({ prompt }) => {
        prompts.push(prompt);
        return prompts.length === 1 ? "no information available" : `<quote>${quote}</quote>\nAnswer: ${answer}`;
      },
    }, q, ranked, memories, opts);
    expect(prompts).toHaveLength(2);
    return { result, prompts };
  }
  return { prior: await run(options), enabled: await run(active(options)) };
}

it.each(["inline", "field"] as const)("qeo-cited-recheck: rejects an offset-only quote with %s layout", async layout => {
  const { prior, enabled } = await recheckWithQuote(layout, leapOffset.trim(), corpus, "-4 calendar days");
  expect(prior.result.answer).toBe("no information available");
  expect(enabled.prompts[0]).toContain(leapOffset);
  expect(enabled.result.answer).toBe("no information available");
  expect(enabled.result.citedRecheck).toStrictEqual({ converted: false, quotes: [leapOffset.trim()], kept: "quote-not-in-context" });
  expect(enabled.prompts[1]).toBe(prior.prompts[1]);
});

it.each(["inline", "field"] as const)("qeo-cited-recheck positive control: accepts a source quote with %s layout", async layout => {
  const quote = "Ana: I visited Lisbon yesterday.";
  const { prior, enabled } = await recheckWithQuote(layout, quote, corpus, "Lisbon yesterday");
  for (const { result } of [prior, enabled]) {
    expect(result.answer).toBe("Lisbon yesterday");
    expect(result.citedRecheck).toStrictEqual({ converted: true, quotes: [quote] });
  }
});

it.each(["inline", "field"] as const)("qeo-cited-recheck positive control: retains offset-shaped source text with %s layout", async layout => {
  const memories = [corpus[0]!, item("note", `Ana: My literal note says${leapOffset}`, "2024-02-28")];
  const { prior, enabled } = await recheckWithQuote(layout, leapOffset.trim(), memories, "-4 calendar days");
  for (const { result } of [prior, enabled]) {
    expect(result.answer).toBe("-4 calendar days");
    expect(result.citedRecheck).toStrictEqual({ converted: true, quotes: [leapOffset.trim()] });
  }
});

it("forwards own true from answerQuestion and never evaluates an offset getter", async () => {
  const question = { ...q, referenceDate: base.referenceDate };
  const conflict = { ...base, referenceDate: "2024/03/02" };
  const direct = (options: AnswerContextOptions) => buildAnswerPrompt(question, ranked, corpus, options).prompt;
  async function capture(options: AnswerContextOptions, expected: string, query: MemoryEvalQuestion = question) {
    const prompts: string[] = [];
    const attempt = await answerQuestion({ id: "fake", complete: async ({ prompt }) => { prompts.push(prompt); return "Ana visited Lisbon."; } }, query, ranked, corpus, options);
    expect(prompts).toEqual([expected]);
    expect(attempt.contextIds).toEqual(["note", "visit"]);
    expect(attempt.contextK).toBe(2);
    return attempt;
  }
  const old = direct(base);
  const baseline = await capture(conflict, old);
  for (const enumerable of [true, false]) {
    const effective = direct(active(base, enumerable));
    expect(effective).toContain(leapOffset);
    expect(effective).not.toBe(old);
    const attempt = await capture(active(conflict, enumerable), effective);
    expect(attempt).toStrictEqual({ ...baseline, promptTokensEstimate: Math.ceil(effective.length / 4) });
  }
  const other = direct(active(conflict));
  expect(other).toContain('-2 calendar days (before question date)');
  await capture(active(conflict), other, q);
  const { referenceDate: _, ...noDate } = base;
  expect(direct(active(noDate))).toBe(direct(noDate));
  const get = vi.fn(() => { throw new Error("offset getter ran"); });
  const inactive: Array<(opts: AnswerContextOptions) => AnswerContextOptions> = [
    opts => opts,
    opts => Object.assign(Object.create({ questionEventOffset: true }), opts),
    ...[false, "true", 1].map(value => (opts: AnswerContextOptions) => Object.defineProperty({ ...opts }, "questionEventOffset", { value, enumerable: true })),
    opts => Object.defineProperty({ ...opts }, "questionEventOffset", { get, enumerable: true }),
  ];
  for (const decorate of inactive) {
    expect(direct(decorate(base))).toBe(old);
    expect(JSON.stringify(await capture(decorate(conflict), old))).toBe(JSON.stringify(baseline));
  }
  expect(get).not.toHaveBeenCalled();
});
