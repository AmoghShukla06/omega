import { describe, expect, it, vi } from "vitest";
import { answerQuestion, buildAnswerPrompt, type AnswerContextOptions } from "./answering.js";
import { DIRECT_ANSWERER_PROMPT_EVIDENCE, DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE } from "./answer-format.js";
import { hasAnswerSupport } from "./answer-support-gate.js";
// Namespace import: the joint gate is read through the module so the suite loads before it exists.
import * as gate from "./answer-support-gate.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

vi.mock("../strategy/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../strategy/index.js")>();
  return { ...actual, planMemoryRetrieval: (...args: Parameters<typeof actual.planMemoryRetrieval>) =>
    ({ ...actual.planMemoryRetrieval(...args), answerBudget: 3 }) };
});

const question = (text = "When was Nadia's camping trip?"): MemoryEvalQuestion => ({
  id: "q", text, goldAnswer: "unused", questionType: "unused", evidenceIds: []
});
const corpus: MemoryEvalCorpusItem[] = [
  { id: "m1", sessionId: "s", timestamp: "2023-06-01", text: "Sonia: My camping trip was in May." },
  { id: "m2", sessionId: "s", timestamp: "2023-06-02", text: "Sonia: Camping was fun." },
  { id: "m3", sessionId: "s", timestamp: "2023-06-03", text: "Sonia: I packed a tent." }
];
const ids = corpus.map(({ id }) => id);
// Literal base 9f16d271 bytes, not a comparison between two potentially changed implementations.
const GROUNDED = 'You are answering a question using memories recalled from past conversations.\n' +
  'Use ONLY the memories below. Do not invent names, dates, numbers or places that do not appear in them.\n' +
  'If the memories do not contain the answer, say exactly: no information available.\n' +
  'Give the answer itself and nothing else. Do not restate the question, do not repeat its subject back, and do not explain your reasoning. Give a date or time as the calendar date it refers to, never as "yesterday" or "last week".\n';
const baselinePrompt = (text: string) => `${GROUNDED}\nMemories, oldest first:\n(2023-06-01) Sonia: My camping trip was in May.\n\nQuestion: ${text}\n\nAnswer:`;
const raw = "- a remembered item\nAnswer: May";
const on: AnswerContextOptions = { contextK: 1, answerFromRecalledEvidence: true, typedResolutionBeforeRefusal: false };
const marker = (value: object) => Reflect.get(value, "evidenceGate");

function offOptions(kind: string): AnswerContextOptions {
  const options: AnswerContextOptions = { contextK: 1, typedResolutionBeforeRefusal: false };
  if (kind === "false") Object.defineProperty(options, "answerFromRecalledEvidence", { value: false, enumerable: true });
  if (kind === "inherited") Object.setPrototypeOf(options, { answerFromRecalledEvidence: true });
  if (kind === "accessor") Object.defineProperty(options, "answerFromRecalledEvidence", {
    enumerable: true, get() { throw new Error("opt-in getter must never run"); }
  });
  return options;
}

describe("913b answer support contract (deterministic fixtures, no provider)", () => {
  it.each(["omitted", "false", "inherited", "accessor"])("OFF_BYTES_UNCHANGED %s", async (kind) => {
    for (const text of [question().text, "How many camping trips did Sonia take?"]) {
      const expectedPrompt = baselinePrompt(text);
      const built = buildAnswerPrompt(question(text), ids, corpus, offOptions(kind));
      expect(JSON.stringify(built)).toBe(JSON.stringify({ prompt: expectedPrompt, contextIds: ["m1"], contextK: 1, finalAnswerLine: false }));
      expect(Object.hasOwn(built, "evidenceGate")).toBe(false);
      const complete = vi.fn(async () => raw);
      const attempt = await answerQuestion({ id: "stub", complete }, question(text), ids, corpus, offOptions(kind));
      expect(complete).toHaveBeenCalledExactlyOnceWith({ prompt: expectedPrompt });
      expect(JSON.stringify(attempt)).toBe(JSON.stringify({ questionId: "q", answer: raw,
        contextK: 1, contextIds: ["m1"], model: "stub", looksTruncated: false,
        promptTokensEstimate: Math.ceil(expectedPrompt.length / 4) }));
      expect(Object.hasOwn(attempt, "evidenceGate")).toBe(false);
    }
  });

  it("ON_UNSUPPORTED_SUBJECT_USES_GROUNDED", async () => {
    const built = buildAnswerPrompt(question(), ids, corpus, on);
    expect(built.prompt).toBe(baselinePrompt(question().text));
    expect(built.contextIds).toEqual(["m1"]);
    expect(built.contextK).toBe(1);
    expect(built.finalAnswerLine).toBe(false);
    expect(marker(built)).toBe("grounded-no-support");
    const complete = vi.fn(async () => raw);
    const attempt = await answerQuestion({ id: "stub", complete }, question(), ids, corpus, on);
    expect(complete).toHaveBeenCalledExactlyOnceWith({ prompt: built.prompt });
    expect(attempt.answer).toBe(raw);
    expect(attempt.contextK).toBe(1);
    expect(marker(attempt)).toBe("grounded-no-support");
  });

  it("ON_SUPPORTED_SUBJECT_KEEPS_EVIDENCE", async () => {
    const q = question("When was Sonia's camping trip?");
    const built = buildAnswerPrompt(q, ids, corpus, on);
    expect(built.prompt.startsWith(DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE)).toBe(true);
    expect(built.contextK).toBe(3);
    expect(built.contextIds).toEqual(ids);
    expect(built.finalAnswerLine).toBe(true);
    expect(marker(built)).toBe("evidence");
    const attempt = await answerQuestion({ id: "stub", complete: async () => raw }, q, ids, corpus, on);
    expect(attempt.answer).toBe("May");
    expect(marker(attempt)).toBe("evidence");
  });

  it.each([DIRECT_ANSWERER_PROMPT_EVIDENCE, DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE])("ON_PROMPTS_KEEP_EXACT_REFUSAL_SENTENCE %#", (prompt) => {
    expect(prompt).toContain("If the memories do not contain the answer, say exactly: no information available.");
    expect(prompt).toContain("A memory about a different person, object or event does not answer the question.");
  });

  it("uses provisional planned candidates, but never evidence outside that selected window", () => {
    const supported = [...corpus, { ...corpus[0]!, id: "outside", text: "Nadia: Camping was in April." }];
    const built = buildAnswerPrompt(question(), [...ids, "outside"], supported, on);
    expect(marker(built)).toBe("grounded-no-support");
    expect(built.contextK).toBe(1);
    expect(marker(buildAnswerPrompt(question(), ["m1", "outside", "m2"], supported, on))).toBe("evidence");
    expect(marker(buildAnswerPrompt(question(), ["m1", "outside", "m2"], supported, { ...on, planAnswerBudget: false }))).toBe("grounded-no-support");
    expect(marker(buildAnswerPrompt(question(), ids, supported, on))).toBe("grounded-no-support");
  });

  it("retains explicit instructions with support, but unsupported opt-in must ground without widening", async () => {
    const instruction = "Explicit control instruction";
    const q = question("When did Sonia camp?");
    const supported = buildAnswerPrompt(q, ids, corpus, { ...on, instruction });
    expect(supported.prompt.startsWith(instruction)).toBe(true);
    expect(supported.contextK).toBe(3);
    expect(supported.finalAnswerLine).toBe(false);
    const attempt = await answerQuestion({ id: "stub", complete: async () => raw }, q, ids, corpus, { ...on, instruction });
    expect(attempt.answer).toBe(raw);
    expect(marker(attempt)).toBe("evidence");
    const unsupported = buildAnswerPrompt(question(), ids, corpus, { ...on, instruction });
    expect(unsupported.prompt).toBe(baselinePrompt(question().text));
    expect(unsupported.contextK).toBe(1);
    expect(marker(unsupported)).toBe("grounded-no-support");
  });

  it("keeps default refusal postprocessing and emits the fallback marker", async () => {
    const attempt = await answerQuestion({ id: "stub", complete: async () => "Answer: no information available." }, question(), ids, corpus, on);
    expect(attempt.answer).toBe("no information available.");
    expect(attempt).not.toHaveProperty("typedConversion");
    expect(marker(attempt)).toBe("grounded-no-support");
  });
});

describe("strict predicate grammar", () => {
  const supports = (query: string, ...memories: string[]) => hasAnswerSupport(query, memories, { requirePredicate: true });

  it("R4-UNQUOTED-TITLE-SPAN: internal And belongs to the title, not to coordinated subjects", () => {
    const title = "Who wrote War And Peace?";
    expect(supports(title, "I wrote about War before I heard about Peace.")).toBe(false);
    expect(supports(title, "Leo Tolstoy wrote War and Peace.")).toBe(true);
    expect(supports('Who wrote "War And Peace"?', "I wrote about War before I heard about Peace.")).toBe(false);
    const subjects = "How are Anna and Bill different?";
    expect(supports(subjects, "Anna has a different hobby from Bill.")).toBe(true);
    expect(supports(subjects, "Anna has a different hobby from Kim.")).toBe(false);
  });

  it("R4-POSSESSIVE-SUBJECT: a possessive-led subject retains both the person and the predicate", () => {
    const query = "When did Nadia's daughter camp?";
    expect(supports(query, "Nadia's daughter camped in April.")).toBe(true);
    expect(supports(query, "Nadia's daughter hiked in April.")).toBe(false);
    expect(supports(query, "Sonia's daughter camped in April.")).toBe(false);
  });

  it("R4-ADVERB-HEURISTICS: a verb may end in ly", () => {
    expect(supports("Where did I apply?", "I applied to State University.")).toBe(true);
    expect(supports("Where did I apply?", "I toured State University.")).toBe(false);
  });

  it("R6-UNQUOTED-TITLE-SPAN: lowercase connectors stay inside an object-position title", () => {
    for (const title of ["Who wrote War and Peace?", "Who wrote War And Peace?"]) {
      expect(supports(title, "I wrote about War before I heard about Peace."), title).toBe(false);
      expect(supports(title, "Tolstoy wrote War and Peace."), title).toBe(true);
    }
    expect(supports("What did Ada read about Lord of the Rings?", "Ada read about the Lord who rings the bells.")).toBe(false);
    expect(supports("What did Ada read about Lord of the Rings?", "Ada read a book about Lord of the Rings.")).toBe(true);
    // Coordinated subjects stay separate even with a lowercase and.
    expect(supports("Did Anna and Bill camp?", "Bill and Anna camped in May.")).toBe(true);
  });

  it("R6-ADVERB-AS-PREDICATE: a pre-verbal manner adverb cannot stand in for the action", () => {
    const query = "Where did Ada briefly camp?";
    expect(supports(query, "Ada briefly hiked in April.")).toBe(false);
    expect(supports(query, "Ada camped by the lake.")).toBe(false);
    expect(supports(query, "Ada briefly camped by the lake.")).toBe(true);
  });

  it("R6-FRONT-NAME-ANCHOR-UNPINNED: a name inside the fronted object is still required", () => {
    const query = "Which Paris museum did I visit?";
    expect(supports(query, "I visited a museum.")).toBe(false);
    expect(supports(query, "I visited a museum in Rome.")).toBe(false);
    expect(supports(query, "I visited a Paris museum.")).toBe(true);
  });

  it("R6-TITLE-CONNECTOR-JOINS-PLACE-AND-DATE: a connector before a month or weekday ends the place name", () => {
    // Regular verbs: irregular past forms (flew, went) are not folded, so they stay unsupported (monotone).
    const may = "Did Ada travel to Rome in May?";
    expect(supports(may, "Ada traveled to Rome in early May.")).toBe(true);
    expect(supports(may, "Ada traveled to Rome in early June.")).toBe(false);
    expect(supports(may, "Ada traveled to Paris in May.")).toBe(false);
    expect(supports(may, "Ada traveled to Rome.", "Ada camped in May.")).toBe(false);
    const friday = "Did Ada travel to Paris on Friday?";
    expect(supports(friday, "Ada traveled to Paris early on Friday.")).toBe(true);
    expect(supports(friday, "Ada traveled to Paris on Friday.")).toBe(true);
    expect(supports(friday, "Ada traveled to Paris early on Monday.")).toBe(false);
    expect(supports(friday, "Ada camped on Friday.", "Ada traveled to Paris.")).toBe(false);
    // The title negatives still reject.
    for (const title of ["Who wrote War and Peace?", "Who wrote War And Peace?"]) {
      expect(supports(title, "I wrote about War before I heard about Peace."), title).toBe(false);
    }
  });

  it("R7-DATE-HEAD-SPLITS-TITLE-RUN (title): March of the Penguins stays one contiguous anchor", () => {
    const penguins = "Did Ada appear in March of the Penguins?";
    expect(supports(penguins, "In March, Ada appeared with the Penguins.")).toBe(false);
    expect(supports(penguins, "Ada appeared in March of the Penguins.")).toBe(true);
  });

  it("R7-DATE-HEAD-SPLITS-TITLE-RUN (place): Sunday River stays one contiguous anchor", () => {
    const river = "Did Ada travel to Sunday River?";
    expect(supports(river, "On Sunday Ada traveled to the river.")).toBe(false);
    expect(supports(river, "Ada traveled to Sunday River.")).toBe(true);
  });

  it("R7-DATE-HEAD-SPLITS-TITLE-RUN (run): Monday Night Football stays one contiguous anchor", () => {
    const football = "Did Ada watch Monday Night Football?";
    expect(supports(football, "On Monday night Ada watched football.")).toBe(false);
    expect(supports(football, "Ada watched Monday Night Football.")).toBe(true);
  });

  it("R7-DATE-HEAD-SPLITS-TITLE-RUN (break): a place run stops before a date only when the date ends the phrase", () => {
    const placeTitle = "Did Ada travel to Rome for March of the Penguins?";
    expect(supports(placeTitle, "Ada traveled to Rome in March with the Penguins.")).toBe(false);
    expect(supports(placeTitle, "Ada traveled to Rome for March of the Penguins.")).toBe(true);
    // Date words that end the phrase still split from the place (r7 positives).
    expect(supports("Did Ada travel to Rome in May?", "Ada traveled to Rome in early May.")).toBe(true);
    expect(supports("Did Ada travel to Paris on Friday?", "Ada traveled to Paris early on Friday.")).toBe(true);
  });

  it("R7-DATE-HEAD-SPLITS-TITLE-RUN (possessive): a possessive date keeps the same-unit complement requirement", () => {
    const trip = "Did Ada visit on Monday's trip to the zoo?";
    expect(supports(trip, "Ada visited on Monday.", "Ada went on a trip to the zoo.")).toBe(false);
    expect(supports(trip, "Ada visited on Monday's trip to the lake.")).toBe(false);
    expect(supports(trip, "On Monday Ada visited the zoo.")).toBe(false);
    expect(supports(trip, "Ada visited on Monday's trip to the zoo.")).toBe(true);
  });

  it("R6-POSSESSIVE-COMPLEMENT: the requested location is required in the same evidence unit", () => {
    const query = "When did Nadia's daughter camp at the zoo?";
    expect(supports(query, "Nadia's daughter camped in April.")).toBe(false);
    expect(supports(query, "Nadia's daughter camped at the lake in April.")).toBe(false);
    expect(supports(query, "Nadia's daughter camped in April.", "Sonia went to the zoo.")).toBe(false);
    expect(supports(query, "Nadia's daughter camped at the zoo in April.")).toBe(true);
  });

  it("R6-MONOTONE: a named subject never replaces the complement's content words", () => {
    const query = "What did Ada research about adoption agencies?";
    expect(supports(query, "Ada researched local history.")).toBe(false);
    expect(supports(query, "Ada researched the fees at adoption agencies.")).toBe(true);
    expect(supports("Where have Ada and Bill seen elephants?", "Ada and Bill have seen lions.")).toBe(false);
    expect(supports("Where have Ada and Bill seen elephants?", "Ada and Bill have seen elephants in Kenya.")).toBe(true);
    // A name never releases the fronted object either.
    expect(supports("Which Paris museum did I visit?", "I visited Paris last summer.")).toBe(false);
    expect(supports("Which Paris museum did I visit?", "I visited a Paris museum.")).toBe(true);
    expect(supports("What kind of dog did Anna adopt?", "Anna adopted a cat.")).toBe(false);
    expect(supports("What instrument does Ada play?", "Ada plays football.")).toBe(false);
  });

  it("R4-ADVERB-HEURISTICS: recently can precede or follow the location", () => {
    for (const query of ["What did I research recently at the zoo?", "What did I research at the zoo recently?"]) {
      expect(supports(query, "I researched animals at the zoo yesterday.")).toBe(true);
      expect(supports(query, "I researched travel recently.", "I visited the zoo yesterday.")).toBe(false);
    }
  });
});

describe("pure subject heuristic", () => {
  it.each([
    ["possessive Will is not an auxiliary", "When was Will's camping trip?", ["Sonia: My camping trip was in May."], false],
    ["possessive May is not an auxiliary", "When was May's camping trip?", ["Sonia went camping."], false],
    ["quoted contraction is not a truncated name", "Who wrote 'don't look back'?", ["Don wrote a different book."], false],
    ["quoted contraction matches whole title", "Who wrote 'don't look back'?", ["Jo wrote don't look back."], true],
    ["quoted title keeps internal scaffolding", 'Who wrote "War And Peace"?', ["Leo Tolstoy wrote War And Peace."], true],
    ["quoted title keeps leading scaffolding", 'Who wrote "Of Mice And Men"?', ["Paul wrote Of Mice And Men."], true],
    ["possessive name beats shared camping", "When was Nadia's camping trip?", ["Sonia went camping."], false],
    ["curly possessive name", "When was Nadia’s camping trip?", ["nadia went camping."], true],
    ["quoted span beats generic topic", 'Who wrote "Blue Lantern"?', ["Someone wrote Red Lantern."], false],
    ["quoted span matches complete sequence", 'Who wrote "Blue Lantern"?', ["The blue lantern was written by Jo."], true],
    ["single quoted span", "Who wrote 'Blue Lantern'?", ["Someone wrote Blue Sky."], false],
    ["lowercase content", "where is the observatory?", ["the observatory is on the hill"], true],
    ["lowercase no overlap", "where is the observatory?", ["the library is on the hill"], false],
    ["no anchors", "What is it?", ["It is here."], false],
    ["multiword name", "Where did Mary Ann camp?", ["Mary Ann camped in Utah."], true],
    ["multiword not split across people", "Where did Mary Ann camp?", ["Mary camped with Ann."], false],
    ["token boundaries", "Where did Ann camp?", ["Joanne camped in Utah."], false],
    ["all strong anchors in one memory", 'When did Nadia read "Blue Lantern"?', ["Nadia read Red Lantern.", "Sonia read Blue Lantern."], false],
    ["no selected memories", "When did Nadia camp?", [], false],
    ["possessive lowercase name beats shared camping", "when was nadia's camping trip?", ["sonia went camping"], false]
  ] as const)("%s", async (_name, text, memories, expected) => {
    // Dynamic import allows the RED suite to load before the new pure helper exists.
    const { hasAnswerSubjectSupport } = await import("./answer-support-gate.js");
    expect(hasAnswerSubjectSupport(text, memories)).toBe(expected);
  });
});

describe("hasJointAnswerSubjectSupport", () => {
  const joint = (question: string, memories: readonly string[]): boolean =>
    (Reflect.get(gate, "hasJointAnswerSubjectSupport") as (question: string, memories: readonly string[]) => boolean)(question, memories);
  const split = ["Nadia researched adoption agencies.", "Sonia went camping."];

  it("JOINT_GATE_SPLIT_ANCHORS_TRUE", () => {
    expect(gate.hasAnswerSubjectSupport("Who went camping, Nadia or Sonia?", split)).toBe(false);
    expect(joint("Who went camping, Nadia or Sonia?", split)).toBe(true);
    expect(joint("Which is older, Morgan's dog or Ari's cat?", ["Morgan's dog is nine.", "Ari's cat is four."])).toBe(true);
  });

  it("JOINT_GATE_MISSING_ANCHOR_FALSE", () => {
    expect(joint("Did Nadia and Jordan go camping?", split)).toBe(false);
    expect(joint("Who went camping, Nadia or Sonia?", [])).toBe(false);
    expect(joint('When did Nadia read "Blue Lantern"?', ["Nadia read Red Lantern.", "Sonia went camping."])).toBe(false);
  });

  it("JOINT_GATE_NO_ANCHORS_EQUALS_SUBJECT_GATE", () => {
    for (const [question, memories] of [
      ["where is the observatory?", ["the observatory is on the hill"]],
      ["where is the observatory?", ["the library is on the hill"]],
      ["What is it?", ["It is here."]],
      ["what did someone research about adoption?", split],
      ["what did someone research about adoption?", []]
    ] as const) {
      expect(joint(question, memories)).toBe(gate.hasAnswerSubjectSupport(question, memories));
    }
  });

  it("JOINT_GATE_SPAN_NOT_ACROSS_RECORDS", () => {
    expect(joint("Where did Mary Ann camp?", ["Jo camped with Mary", "Ann camped in Utah."])).toBe(false);
    expect(joint("Where did Mary Ann camp?", ["Mary camped with Ann."])).toBe(false);
    expect(joint("Where did Mary Ann camp?", ["Mary Ann camped in Utah."])).toBe(true);
  });

  it("JOINT_GATE_MONOTONE", () => {
    const question = "Who went camping, Nadia or Sonia?";
    const pool = [...split, "Jordan stayed home.", "Sonia: the camping trip was in May.", "unrelated record"];
    for (let mask = 0; mask < 1 << pool.length; mask += 1) {
      const subset = pool.filter((_, index) => (mask & (1 << index)) !== 0);
      if (!joint(question, subset)) continue;
      for (const extra of pool) expect(joint(question, [...subset, extra])).toBe(true);
    }
    expect(joint(question, pool)).toBe(true);
  });
});

// an opening word of the question (greeting, recall request, discourse opener) is not a subject.
describe("lead words are not subject anchors", () => {
  const subject = (question: string, memories: readonly string[]) => gate.hasAnswerSubjectSupport(question, memories);
  const joint = (question: string, memories: readonly string[]) =>
    (Reflect.get(gate, "hasJointAnswerSubjectSupport") as (question: string, memories: readonly string[]) => boolean)(question, memories);

  it.each([
    ["greeting with a comma", "Hey, what is my locker code?", ["My locker code is 4417."]],
    ["time opener with a comma", "Currently, where is the spare key?", ["The spare key is under the blue planter."]],
    ["recall request keeps the possessive subject", "Remind me what my landlord's name is", ["My landlord is called Tomas Reyne."]],
    ["any opener set off by a comma", "Honestly, where did I park the van?", ["I park the van on level four."]],
    ["request addressed to the assistant", "Show me where I stored the ladder", ["The ladder is stored in the shed."]],
    ["opener after an earlier sentence", "I lost my notes. Again, which shelf holds the atlas?", ["The atlas sits on shelf three."]],
    ["one-word sentence before the question", "Thanks.\nOkay, which team am I on?", ["I am on the platform team."]],
    ["greeting before a name keeps the name", "Hey Priya, where did you move?", ["Priya moved to Lisbon."]],
    ["greeting before a multi-word name", "Hey, when did Vaelor Observatory open?", ["Vaelor Observatory opened in 2019."]]
  ] as const)("LEAD_WORD_SUPPORTED: %s", (_name, question, memories) => {
    expect(subject(question, memories)).toBe(true);
  });

  it("LEAD_WORD_JOINT_SUPPORTED: anchors spread over records without the opener", () => {
    expect(joint("Hey, where did Priya meet Tomas?", ["Priya flew to Oslo.", "Tomas met her in Oslo."])).toBe(true);
  });

  it.each([
    ["sentence-initial name anchors", "Priya moved where?", ["Bob moved to Lisbon."], false],
    ["sentence-initial name with support", "Priya moved where?", ["Priya moved to Lisbon."], true],
    ["multi-word run stays one anchor", "Vaelor Observatory opened when?", ["The observatory opened in May."], false],
    ["title inside the sentence keeps its first word", "Did I watch After Life?", ["I watched Life of Pi."], false],
    ["title inside the sentence with support", "Did I watch After Life?", ["I watched After Life on Friday."], true],
    ["greeting, no supporting memory", "Hey, what is my locker code?", ["I bought oat milk."], false],
    ["time opener, no supporting memory", "Currently, where is the spare key?", ["The car is in the garage."], false],
    ["recall request, possessive subject missing", "Remind me what my landlord's name is", ["My dentist is called Dr Holt."], false],
    ["greeting before a name, name missing", "Hey Priya, where did you move?", ["Bob moved to Lisbon."], false]
  ] as const)("LEAD_WORD_GUARD: %s", (_name, question, memories, expected) => {
    expect(subject(question, memories)).toBe(expected);
  });

  it("LEAD_WORD_JOINT_GUARD: a missing name still blocks joint support", () => {
    expect(joint("Hey, where did Priya meet Tomas?", ["Priya flew to Oslo.", "Bob met her in Oslo."])).toBe(false);
  });
});

// (reviewed): a set-off opening name that a later personal pronoun refers back to is the subject.
describe("set-off opening name with a pronoun stays an anchor", () => {
  it.each([
    ["comma", "Priya, where does she work?", ["Bob likes to work at the bakery."]],
    ["colon", "Priya: where does she work?", ["Bob likes to work."]],
    ["question mark", "Priya? What is her hometown?", ["Bob has a hometown."]],
    ["possessive pronoun", "Elena, what is her phone number?", ["Bob's phone number is 555."]],
    ["full stop", "Alice. Where is she located?", ["Bob is located far away."]],
    ["plural pronoun", "Okafor, where do they live?", ["Bob and Ann live in Leeds."]]
  ] as const)("LEAD_WORD_REFERENT_GUARD: %s", (_name, question, memories) => {
    expect(gate.hasAnswerSubjectSupport(question, memories)).toBe(false);
    expect(gate.hasJointAnswerSubjectSupport(question, memories)).toBe(false);
  });

  it("LEAD_WORD_REFERENT_SUPPORTED: the named record supports the question", () => {
    expect(gate.hasAnswerSubjectSupport("Priya, where does she work?", ["Priya works at the bakery."])).toBe(true);
  });
});
