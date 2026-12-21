import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ingestMemoryConversation, writeAcceptedConversationFacts, type MemoryConversationOptions } from "../ingest/pipeline.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { conversationFactPrompt } from "./conversation-facts.js";
import type { ConversationFactInput, ConversationFactWriter } from "./types.js";
import type { MemoryRecord } from "../types.js";

// Byte comparisons across stores: fix the clock, and name generated record ids by first appearance.
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-01-01T00:00:00Z")); });
// A speech fact's key names its cited records by store id, and the write screen reads the key. About 1 in 700 random
// `mem_<uuid>` ids holds a digit run the screen takes for a card number ("80933542-7109-4"), which drops or masks the
// fact by chance. Store ids here are unique and hold no digit run, so a test checks admission, not luck.
vi.mock("../internal/id.js", async (original) => {
  const actual = await original<typeof import("../internal/id.js")>();
  let next = 0;
  const letters = (n: number) => n.toString(6).replace(/[0-5]/g, (d) => "abcdef"[Number(d)]!).padStart(12, "a");
  return { ...actual, createId: (prefix: string) => prefix === "mem" ? `mem_aaaaaaaa-aaaa-4aaa-aaaa-${letters(next++)}` : actual.createId(prefix) };
});
afterEach(() => { vi.useRealTimers(); });
function normalized(records: readonly MemoryRecord[]): string {
  const ids = new Map<string, string>();
  return JSON.stringify(records).replace(/mem_[0-9a-f-]{36}/g, id => {
    if (!ids.has(id)) ids.set(id, `id${ids.size}`);
    return ids.get(id)!;
  });
}
const isSpeech = (r: MemoryRecord) => (r.metadata?.fact as { subject?: unknown } | undefined)?.subject === "assistant";

const participants = [{ id: "u", name: "Alex" }, { id: "a", name: "Robin" }];
const recipe = { conversationId: "c", sessionId: "s", binding: { scope: "session" as const, sessionId: "s" }, participants };
function turn(role: "user" | "assistant", turnIndex: number, content: string) {
  return { turnId: `t${turnIndex}`, turnIndex, role, speaker: role === "user" ? "u" : "a", content,
    timestamp: `2023-05-0${turnIndex + 1}T10:00:00Z` };
}
const recommendation = turn("assistant", 1, "I recommend Oolong.");
// A misleading model output must never establish or correct a user preference on the assistant's authority.
function proposal(input: ConversationFactInput, mixed = false, clip = false) {
  const last = input.sources.at(-1)!;
  const object = last.role === "user" ? "coffee" : "Oolong";
  return { facts: [{ subject: "Alex", subjectId: "u", kind: "preference", relation: "state:preference.favorite_drink",
    content: `Alex prefers ${object}.`, object, assertionStatus: "asserted", negated: false, event: false,
    supports: (mixed ? input.sources : [last]).map(s => {
      const quote = clip ? "Oolong" : s.content;
      const start = s.start + s.content.indexOf(quote);
      return { recordId: s.recordId, start, end: start + quote.length, quote };
    }) }] };
}
function options(factWriter: ConversationFactWriter = async w => proposal(w)) {
  // W-ON-1: factWindows is "all" by default; these tests pin the legacy single newest window.
  return { store: new InMemoryMemoryStore({ embedder: null }), factWriter, assistantStatements: true, factWindows: undefined };
}

it("ON_ASSISTANT_RECOMMENDATION_BECOMES_ATTRIBUTED_FACT", async () => {
  const opts = options(async w => ({ facts: [...proposal(w).facts, recommended(cite(w.sources.at(-1)!))] }));
  const { factRecords, rawRecords } = await ingestMemoryConversation({ ...recipe, turns: [recommendation] }, opts);
  expect(factRecords).toHaveLength(1);
  expect(factRecords[0]).toMatchObject({ kind: "semantic", metadata: { source: { speaker: "a" }, fact: { subject: "assistant",
    relation: "assistant_recommended", sourceRecordIds: [rawRecords[0]!.id], sourceTurnIds: ["t1"], sourceSpans: [
      { recordId: rawRecords[0]!.id, start: 0, end: recommendation.content.length, quote: recommendation.content }] } } });
});

it("ON_NEVER_UPDATES_USER_PREFERENCE", async () => {
  const opts = options();
  const user = turn("user", 0, "I prefer coffee.");
  const receipt = await ingestMemoryConversation({ ...recipe, turns: [user] }, opts);
  expect(receipt.factRecords[0]).toMatchObject({ kind: "preference", metadata: { fact: { subject: "Alex", validity: { valueKey: '["coffee",false]' } } } });
  const before = JSON.stringify(receipt.factRecords[0]);
  // The assistant pass admits only speaker-attributed speech: a user-subject proposal citing the assistant is dropped.
  const next = await ingestMemoryConversation({ ...recipe, turns: [recommendation] }, opts);
  expect(next.factRecords).toEqual([]);
  expect(JSON.stringify((await opts.store.list()).find(r => r.id === receipt.factRecords[0]!.id))).toBe(before);
});

it("ON_ASSISTANT_QUESTION_ALONE_STILL_REJECTED", async () => {
  const writer = vi.fn(async (w: ConversationFactInput) => proposal(w, false, true));
  const { factRecords } = await ingestMemoryConversation({ ...recipe, turns: [turn("assistant", 0, "Would you like Oolong?")] }, options(writer));
  expect(writer).toHaveBeenCalledOnce();
  expect(factRecords).toEqual([]);
});

it("ON_RENDER_NAMES_SPEAKER", async () => {
  const opts = options(async w => {
    expect(conversationFactPrompt(w)).not.toContain("assistant-only claims are not evidence");
    return { facts: [speechFact(cite(w.sources.at(-1)!))] };
  });
  const { factRecords } = await ingestMemoryConversation({ ...recipe, turns: [recommendation] }, opts);
  expect(factRecords[0]?.content).toBe("Assistant (2023-05-02) said: I recommend Oolong.");
});

it("OFF_BYTE_IDENTICAL", async () => {
  const prompts: string[] = [];
  const store = new InMemoryMemoryStore({ embedder: null });
  const factWriter: ConversationFactWriter = async w => {
    const prompt = conversationFactPrompt(w);
    prompts.push(prompt);
    return { facts: [...proposal(w, true).facts, ...proposal(w).facts] };
  };
  const doc = { ...recipe, turns: [turn("user", 0, "I prefer Oolong."), recommendation] };
  const getter = vi.fn(() => true);
  const base = { store, factWriter };
  // W-ON-1: an omitted option is now ON, so the OFF variants are the explicit own false, an inherited true and an accessor.
  const variants: MemoryConversationOptions[] = [Object.assign({ assistantStatements: false }, base),
    Object.assign(Object.create({ assistantStatements: true }), base),
    Object.defineProperty({ ...base }, "assistantStatements", { enumerable: true, get: getter })];
  let baseline: string | undefined;
  for (const opts of variants) {
    await ingestMemoryConversation(doc, opts);
    const records = await store.list();
    expect(records.filter(r => r.metadata?.fact)).toHaveLength(1);
    baseline ??= JSON.stringify(records);
    expect(JSON.stringify(records)).toBe(baseline);
  }
  expect(getter).not.toHaveBeenCalled();
  expect(prompts).toHaveLength(3);
  expect(new Set(prompts).size).toBe(1);
  const [prefix, json] = prompts[0]!.split("SOURCE_WINDOW\n");
  expect(createHash("sha256").update(`${prefix}SOURCE_WINDOW\n`).digest("hex")).toBe("64b68bf69dee3fbe85d63aad6f0fdea2708f9290a30f320d2b9a02c2409d3cd4");
  expect(JSON.parse(json!)).toMatchObject({ participants });
});

it("AAF-1 an assistant-only import cannot replace a live preference using a historical user citation", async () => {
  const user = turn("user", 0, "I prefer coffee.");
  const correction = turn("assistant", 1, "Actually, Alex prefers Oolong.");
  const writer = vi.fn(async (w: ConversationFactInput) => proposal(w, true));
  const opts = options(writer);
  const first = await ingestMemoryConversation({ ...recipe, turns: [user] }, opts);
  expect(first.factRecords[0]?.metadata?.fact).toMatchObject({ object: "coffee", validity: { valueKey: '["coffee",false]' } });
  const before = JSON.stringify(first.factRecords[0]);
  await ingestMemoryConversation({ ...recipe, turns: [correction] }, opts);
  expect(writer.mock.calls[1]![0].sources.map(s => s.turnId)).toEqual(["t0", "t1"]);
  const preferences = (await opts.store.list()).filter(r => r.kind === "preference");
  expect(preferences.map(r => JSON.stringify(r))).toEqual([before]);
});

it("AAF-1 a mixed citation dates the user fact exactly as OFF does", async () => {
  const doc = { ...recipe, turns: [turn("user", 0, "I prefer Oolong."), recommendation] };
  const writer: ConversationFactWriter = async w => proposal(w, true);
  const [off, on] = await onOff([doc], writer);
  expect(on.user).toBe(off.user);
  expect(JSON.parse(on.user)).toMatchObject([{ kind: "preference", metadata: { fact: { object: "Oolong", sourceTurnIds: ["t0", "t1"] } } }]);
  expect(on.speech).toBe("[]");
});

it.each([
  ["contradictory value", "I still prefer coffee.", "Actually, Alex prefers Oolong.", false],
  ["unsupported negation", "I prefer Oolong.", "Actually, Alex does not prefer Oolong.", true],
  ["negation omitted", "I do not prefer Oolong.", "Actually, Alex prefers Oolong.", false],
  ["same value but unrelated assertion", "I bought Oolong yesterday.", "Actually, Alex prefers Oolong.", false],
  ["same value but different subject", "Robin prefers Oolong.", "Actually, Alex prefers Oolong.", false]
] as const)("AAF-1B a mixed %s gives byte-identical user facts ON and OFF", async (_name, user, assistant, negated) => {
  const writer: ConversationFactWriter = async w => {
    if (w.sources.length === 1) return proposal(w);
    const supports = w.sources.filter(s => s.turnId !== "t0").map(s => cite(s));
    return { facts: [{ ...proposal(w).facts[0]!, supports, negated, assertionStatus: negated ? "negated" : "asserted",
      content: negated ? "Alex does not prefer Oolong." : "Alex prefers Oolong." }, speechFact(cite(w.sources.at(-1)!))] };
  };
  const docs = [{ ...recipe, turns: [turn("user", 0, "I prefer coffee.")] },
    { ...recipe, turns: [turn("user", 1, user), turn("assistant", 2, assistant)] }];
  const [off, on] = await onOff(docs, writer);
  expect(on.user).toBe(off.user);
  expect(JSON.parse(on.speech)).toMatchObject([{ kind: "semantic", content: `Assistant (2023-05-03) said: ${assistant}`,
    metadata: { source: { speaker: "a", turnId: "t2" }, fact: { subject: "assistant", relation: "assistant_said", object: assistant } } }]);
  expect(JSON.parse(on.speech)[0].metadata.fact).not.toHaveProperty("validity");
});

it("AAF-2 OFF forwards only own enumerable import options to derived writes", async () => {
  const store = new InMemoryMemoryStore({ embedder: null });
  const writer = vi.fn(async (w: ConversationFactInput) => proposal(w));
  const inherited: MemoryConversationOptions = Object.assign(Object.create({ factWriter: writer }), { store });
  const { rawRecords, factRecords } = await ingestMemoryConversation({ ...recipe, turns: [turn("user", 0, "I prefer coffee.")] }, inherited);
  expect(rawRecords).toHaveLength(1);
  expect(writer).not.toHaveBeenCalled();
  expect(factRecords).toEqual([]);
});

it("AAF-9 a mixed import retry backfills its submitted user assertion after a timeout", async () => {
  const doc = { ...recipe, turns: [turn("user", 0, "I prefer Oolong."), recommendation] };
  const opts = options(async w => proposal(w, true));
  const stalled = vi.fn(async () => new Promise<never>(() => {}));
  const initial = await ingestMemoryConversation(doc, { ...opts, factWriter: stalled, factTimeoutMs: 10 });
  expect(stalled).toHaveBeenCalledTimes(2); // the legacy user pass, then the separate assistant pass
  expect(initial.rawRecords).toHaveLength(2);
  expect(initial.factRecords).toEqual([]);

  // History alone isn't a retry of the user's assertion. The same-store, identical import is.
  const assistantOnly = await ingestMemoryConversation({ ...recipe, turns: [recommendation] }, opts);
  expect(assistantOnly.factRecords).toEqual([]);
  const retry = await ingestMemoryConversation(doc, opts);
  expect(retry.rawRecords.map(r => r.id)).toEqual(initial.rawRecords.map(r => r.id));
  expect(retry.factRecords).toMatchObject([{ kind: "preference", metadata: {
    fact: { object: "Oolong", validity: { valueKey: '["oolong",false]' } }
  } }]);
  const [off, on] = await onOff([doc], async w => proposal(w, true));
  expect(normalized(retry.factRecords)).toBe(off.user);
  expect(on.user).toBe(off.user);
});

it("AAF-10 OFF snapshots the legacy writer accessor once without reading the opt-in accessor", async () => {
  const writer = vi.fn(async (w: ConversationFactInput) => proposal(w));
  const readWriter = vi.fn(() => writer);
  const readOptIn = vi.fn(() => { throw new Error("opt-in accessor must not run"); });
  const opts = Object.defineProperties({ store: new InMemoryMemoryStore({ embedder: null }) }, {
    factWriter: { enumerable: true, get: readWriter }, assistantStatements: { enumerable: true, get: readOptIn }
  });
  const doc = { ...recipe, turns: [turn("user", 0, "I prefer coffee.")] };
  const result = await ingestMemoryConversation(doc, opts);
  expect(readOptIn).not.toHaveBeenCalled();
  expect(readWriter).toHaveBeenCalledOnce();
  expect(writer).toHaveBeenCalledOnce();
  expect(result.factRecords).toMatchObject([{ kind: "preference", metadata: { fact: { object: "coffee" } } }]);

  const on = Object.defineProperty({ store: opts.store, assistantStatements: true }, "factWriter", { enumerable: true, get: readWriter });
  await ingestMemoryConversation(doc, on);
  // The opt-in import is the OFF path: it snapshots the writer accessor once, exactly as OFF does.
  expect(readWriter).toHaveBeenCalledTimes(2);
});

function cite(source: ConversationFactInput["sources"][number], quote = source.content, from = 0) {
  const offset = source.content.indexOf(quote, from);
  if (offset < 0) throw new Error(`Missing fixture quote in ${source.turnId}`);
  const start = source.start + offset;
  return { recordId: source.recordId, start, end: start + quote.length, quote };
}

function speechFact(...supports: ReturnType<typeof cite>[]) {
  const object = supports.at(-1)!.quote;
  return { subject: "assistant", kind: "semantic", relation: "assistant_said", object,
    content: `The assistant said: ${object}`, assertionStatus: "asserted", event: true, negated: false, supports };
}

it.each([
  ["punctuation-free question", "Will you try Oolong", "Will you try Oolong"],
  ["fragment between abbreviations", "Did you try Dr. Chen’s Blend No. 3?", "Chen’s Blend No."]
])("AAF-3 rejects a %s as an assistant statement", async (_name, content, quote) => {
  // Include an actual recommendation with the same abbreviations; blanket rejection is not a fix.
  const positive = turn("assistant", 1, "I recommend Dr. Chen’s Blend No. 3.");
  const opts = options(async w => ({ facts: [speechFact(cite(w.sources[0]!, quote)), speechFact(cite(w.sources[1]!))] }));
  const { factRecords } = await ingestMemoryConversation({ ...recipe, turns: [turn("assistant", 0, content), positive] }, opts);
  expect(factRecords.map(r => r.content)).toEqual([`Assistant (2023-05-02) said: ${positive.content}`]);
});

it.each(["user-only", "mixed", "mixed with uncited continuation"])("AAF-4 preserves the %s user window at the 8,000-character prompt cap", async kind => {
  const assertion = "I prefer coffee.";
  function doc(size: number) {
    // Four-digit lengths keep both serialized end offsets the same width as the final fixture.
    // Keep the original multi-sentence cap case, and independently exercise positive
    // admission with the same payload size but no uncited part of the user's statement.
    const user = turn("user", 0, kind === "mixed" ? assertion.padEnd(size) : assertion.padEnd(size - 1, " More context") + ".");
    return { ...recipe, turns: kind === "user-only" ? [user] : [user, recommendation] };
  }
  const probe = vi.fn(async (_w: ConversationFactInput) => ({ facts: [] }));
  await ingestMemoryConversation(doc(1000), { ...options(probe), assistantStatements: false });
  const target = doc(1000 + 8000 - conversationFactPrompt(probe.mock.calls[0]![0]).length);
  for (const enabled of [false, true]) {
    const writer = vi.fn(async (w: ConversationFactInput) => {
      const user = w.sources.find(s => s.role === "user");
      return { facts: user ? [{ ...proposal(w).facts[0]!, object: "coffee", content: "Alex prefers coffee.", supports: [cite(user, assertion)] }] : [] };
    });
    const { factRecords } = await ingestMemoryConversation(target, { ...options(writer), assistantStatements: enabled });
    expect(writer).toHaveBeenCalledTimes(enabled && kind !== "user-only" ? 2 : 1);
    const input = writer.mock.calls[0]![0];
    expect(input.sources.map(s => s.turnId)).toEqual(target.turns.map(t => t.turnId));
    expect(conversationFactPrompt(input).length).toBe(8000);
    expect(factRecords).toMatchObject([{ kind: "preference", metadata: { fact: { subject: "Alex", object: "coffee", sourceTurnIds: ["t0"] } } }]);
  }
});

it.each([
  ["AAF-5", "How about Oolong tea?", "I recommend that one."],
  ["AAF-5B", "I bought Oolong yesterday.", "I recommend brewing it at 85°C."]
])("%s keeps '%s' as context without attributing it or the recommendation to the wrong speaker", async (_id, context, speech) => {
  const antecedent = turn("user", 0, context);
  const reply = turn("assistant", 1, speech);
  const opts = options(async w => ({ facts: [speechFact(...w.sources.map(s => cite(s)))] }));
  const { factRecords, rawRecords } = await ingestMemoryConversation({ ...recipe, turns: [antecedent, reply] }, opts);
  expect(factRecords).toMatchObject([{ kind: "semantic", content: `Assistant (2023-05-02) said: ${reply.content}`,
    metadata: { source: { turnId: "t1", speaker: "a" }, fact: { subject: "assistant", relation: "assistant_recommended", object: reply.content,
      sourceSpans: [antecedent, reply].map((t, i) => ({ turnId: t.turnId, recordId: rawRecords[i]!.id, start: 0, end: t.content.length, quote: t.content })) } } }]);
});

it.each([
  ["case-sensitive quotes", "The code is ABC."],
  ["equal quotes at distinct offsets", "The code is AbC."]
])("AAF-6 keeps %s distinct and merges only exact replays", async (_name, second) => {
  const first = "The code is AbC.";
  const doc = { ...recipe, turns: [turn("assistant", 1, `${first} ${second}`)] };
  const opts = options(async w => ({ facts: [speechFact(cite(w.sources[0]!, first)), speechFact(cite(w.sources[0]!, second, first.length))] }));
  const { rawRecords } = await ingestMemoryConversation(doc, opts);
  const storedFacts = async () => (await opts.store.list()).filter(r => r.metadata?.fact);
  const stored = await storedFacts();
  expect(stored).toHaveLength(2);
  for (const [quote, start] of [[first, 0], [second, first.length + 1]] as const) {
    expect(stored).toContainEqual(expect.objectContaining({ content: `Assistant (2023-05-02) said: ${quote}`,
      metadata: expect.objectContaining({ fact: expect.objectContaining({ object: quote,
        sourceSpans: [expect.objectContaining({ recordId: rawRecords[0]!.id, turnId: "t1", quote, start, end: start + quote.length })] }) }) }));
  }
  const replay = await ingestMemoryConversation(doc, opts);
  expect(replay.factRecords).toEqual([]);
  expect(await storedFacts()).toEqual(stored);
});

it("AAF-6B replay with optional user context enriches the original speech record", async () => {
  const question = turn("user", 0, "What tea should I buy?");
  const doc = { ...recipe, turns: [question, recommendation] };
  const opts = options(async w => ({ facts: [speechFact(cite(w.sources[1]!))] }));
  const { factRecords, rawRecords } = await ingestMemoryConversation(doc, opts);
  expect(factRecords).toHaveLength(1);
  const again = await ingestMemoryConversation(doc, opts);
  expect(again.factRecords).toEqual([]);

  const withContext: ConversationFactWriter = async w => ({ facts: [speechFact(...w.sources.map(s => cite(s)))] });
  await ingestMemoryConversation(doc, { ...opts, factWriter: withContext });
  const stored = (await opts.store.list()).filter(r => r.metadata?.fact);
  expect(stored).toHaveLength(1);
  const spans = doc.turns.map((t, i) => expect.objectContaining({ recordId: rawRecords[i]!.id,
    turnId: t.turnId, start: 0, end: t.content.length, quote: t.content }));
  expect(stored[0]).toMatchObject({ id: factRecords[0]!.id, content: `Assistant (2023-05-02) said: ${recommendation.content}`,
    metadata: { source: { speaker: "a", turnId: "t1" }, fact: { relation: "assistant_recommended", object: recommendation.content,
      sourceSpans: expect.arrayContaining(spans) } } });
});

it("AAF-7 dates each cited utterance by its own turn, not the later reaffirmation", async () => {
  const later = turn("assistant", 2, "I still recommend Oolong.");
  const turns = [recommendation, later];
  const opts = options(async w => ({ facts: [speechFact(...w.sources.map(s => cite(s)))] }));
  const { factRecords, rawRecords } = await ingestMemoryConversation({ ...recipe, turns }, opts);
  for (const [i, t] of turns.entries()) {
    // Either two records or separately dated quotations within one record are valid.
    const record = factRecords.find(r => r.content.includes(`Assistant (${t.timestamp.slice(0, 10)}) said: ${t.content}`));
    expect(record?.metadata?.fact).toMatchObject({ relation: "assistant_recommended", sourceSpans: expect.arrayContaining([
      expect.objectContaining({ recordId: rawRecords[i]!.id, turnId: t.turnId, start: 0, end: t.content.length, quote: t.content })
    ]) });
  }
});

it("AAF-3 rejects an abbreviation-clipped tag question but admits a complete statement with the same abbreviations", async () => {
  const question = turn("assistant", 0, "You tried Dr. Chen’s Blend No. 3, right");
  const statement = turn("assistant", 1, "You tried Dr. Chen’s Blend No. 3.");
  const opts = options(async w => ({ facts: [
    speechFact(cite(w.sources[0]!, "You tried Dr.")), speechFact(cite(w.sources[1]!))
  ] }));
  const { factRecords } = await ingestMemoryConversation({ ...recipe, turns: [question, statement] }, opts);
  expect(factRecords.map(r => r.content)).toEqual([`Assistant (2023-05-02) said: ${statement.content}`]);
});

it.each([
  ["refuses a clipped question", "I should try approx. the same amount?", "I should try approx.", false],
  ["admits a complete sentence before a proper noun", "I recommend Oolong. Jasmine is another option.", "I recommend Oolong.", true]
] as const)("AAF-3B %s", async (_name, content, quote, accepted) => {
  const opts = options(async w => ({ facts: [speechFact(cite(w.sources[0]!, quote))] }));
  const { factRecords } = await ingestMemoryConversation({ ...recipe, turns: [turn("assistant", 1, content)] }, opts);
  expect(factRecords.map(r => r.content)).toEqual(accepted ? [`Assistant (2023-05-02) said: ${quote}`] : []);
});

it("AAF-11 a directional statement ending in right is speech, but a tag question is not", async () => {
  const object = "the one on the right";
  const writer: ConversationFactWriter = async w => ({ facts: [speechFact(cite(w.sources[0]!))] });
  const ingest = (text: string) => ingestMemoryConversation({ ...recipe, turns: [turn("assistant", 0, text)] }, options(writer));
  expect((await ingest(`I recommend ${object}, right.`)).factRecords).toEqual([]);
  const { factRecords } = await ingest(`I recommend ${object}.`);
  expect(factRecords).toMatchObject([{ kind: "semantic", metadata: { fact: { subject: "assistant", object: `I recommend ${object}.` } } }]);
});

it.each([
  ["AAF-8", "Would you like some?"],
  ["AAF-3B", "Alex, would you like some?"]
])("%s ON preserves the same user assertion as OFF before the separate question: %s", async (_id, question) => {
  const assertion = "I prefer coffee.";
  const doc = { ...recipe, turns: [turn("user", 0, `${assertion} ${question}`)] };
  const writer: ConversationFactWriter = async w => ({ facts: [
    { ...proposal(w).facts[0]!, supports: [cite(w.sources[0]!, assertion)] }
  ] });
  // Separate stores ensure an OFF write cannot satisfy the ON assertion by deduplication.
  for (const assistantStatements of [false, true]) {
    const { factRecords, rawRecords } = await ingestMemoryConversation(doc, { ...options(writer), assistantStatements });
    expect(factRecords).toMatchObject([{ kind: "preference", content: "Alex prefers coffee.", metadata: {
      source: { turnId: "t0", speaker: "u" }, fact: { subject: "Alex", object: "coffee", sourceSpans: [
        { recordId: rawRecords[0]!.id, turnId: "t0", start: 0, end: assertion.length, quote: assertion }
      ] }
    } }]);
  }
});

it.each(["candidate", "support", "facts array"] as const)("opt-in ignores a writer's %s accessor without calling it", async location => {
  const getter = vi.fn(() => { throw new Error("untrusted getter"); });
  const opts = options(async w => {
    const response = { facts: [speechFact(cite(w.sources[0]!))] };
    if (location === "candidate") Object.defineProperty(response.facts[0]!, "subject", { get: getter });
    if (location === "support") Object.defineProperty(response.facts[0]!.supports[0]!, "recordId", { get: getter });
    if (location === "facts array") Object.defineProperty(response.facts, "0", { get: getter });
    return response;
  });
  const result = await ingestMemoryConversation({ ...recipe, turns: [recommendation] }, opts);
  expect(getter).not.toHaveBeenCalled();
  expect(result.rawRecords).toHaveLength(1);
  expect(result.factRecords).toEqual([]);
});

it("direct live admission reads a writer getter exactly as OFF and never admits speech through it", async () => {
  const counts: number[] = [];
  for (const assistantStatements of [false, true]) {
    const store = options().store;
    const { rawRecords } = await ingestMemoryConversation({ ...recipe, turns: [recommendation] }, { store });
    const get = vi.fn(() => async (w: ConversationFactInput) => ({ facts: [recommended(cite(w.sources[0]!))] }));
    const result = await writeAcceptedConversationFacts(rawRecords, Object.defineProperty({ store, assistantStatements }, "factWriter", { get }));
    expect(result).toEqual([]);
    counts.push(get.mock.calls.length);
  }
  expect(counts[1]).toBe(counts[0]); // Only the OFF user pass reads it; the assistant pass skips an accessor writer.
});

it("an accessor write gate is read by an opt-in import exactly as OFF reads it", async () => {
  const runs = [];
  for (const assistantStatements of [false, true]) {
    const opts = { ...options(), assistantStatements };
    const get = vi.fn(() => undefined);
    Object.defineProperty(opts, "writeGate", { get, enumerable: true });
    const receipt = await ingestMemoryConversation({ ...recipe, turns: [recommendation] }, opts).then(r => normalized(r.rawRecords), e => String(e));
    runs.push([receipt, get.mock.calls.length]);
  }
  expect(runs[1]).toEqual(runs[0]);
});

it("direct live admission reads a supplied raw role accessor exactly as OFF and skips the assistant pass", async () => {
  const runs = [];
  for (const assistantStatements of [false, true]) {
    const opts = { ...options(async w => ({ facts: [recommended(cite(w.sources[0]!))] })), assistantStatements };
    const { rawRecords } = await ingestMemoryConversation({ ...recipe, turns: [recommendation] }, { store: opts.store });
    const get = vi.fn(() => "assistant");
    const raw = rawRecords[0]!;
    const source = Object.defineProperty({ ...(raw.metadata!.source as object) }, "role", { get, enumerable: true });
    const result = await writeAcceptedConversationFacts([{ ...raw, metadata: { ...raw.metadata, source } }], opts);
    runs.push([result, get.mock.calls.length]);
  }
  expect(runs[1]).toEqual(runs[0]);
  expect(runs[1]![0]).toEqual([]);
});

it("ON reads a role accessor exactly as OFF and stores the same bytes", async () => {
  const runs = [];
  for (const assistantStatements of [false, true]) {
    const opts = { ...options(), assistantStatements };
    let reads = 0;
    const ambiguous = Object.defineProperty(turn("user", 0, "I prefer coffee."), "role", {
      enumerable: true, get() { return ++reads <= 2 ? "assistant" : "user"; }
    });
    const outcome = await ingestMemoryConversation({ ...recipe, turns: [ambiguous] }, opts).then(() => "ok", e => String(e));
    runs.push([outcome, reads, normalized((await opts.store.list()).filter(r => !isSpeech(r)))]);
  }
  expect(runs[1]).toEqual(runs[0]);
});

it("refuses a clipped question before a mountain name", async () => {
  const opts = options(async w => ({ facts: [speechFact(cite(w.sources[0]!, "You climbed Mt."))] }));
  const receipt = await ingestMemoryConversation({ ...recipe, turns: [turn("assistant", 0, "You climbed Mt. Rainier, right?")] }, opts);
  expect(receipt.factRecords).toEqual([]);
});

it("bare huh still marks an assistant confirmation question", async () => {
  const opts = options(async w => ({ facts: [speechFact(cite(w.sources[0]!))] }));
  const receipt = await ingestMemoryConversation({ ...recipe, turns: [turn("assistant", 0, "You prefer coffee huh.")] }, opts);
  expect(receipt.factRecords).toEqual([]);
});

it("recognizes an already stored contextual speech key when a replay omits the user context", async () => {
  const question = turn("user", 0, "What tea do you recommend?");
  const doc = { ...recipe, turns: [question, recommendation] };
  const opts = options(async w => ({ facts: [speechFact(...w.sources.map(s => cite(s)))] }));
  const first = await ingestMemoryConversation(doc, opts);
  const saved = first.factRecords[0]!;
  const metadata = saved.metadata!.fact as import("../types.js").JsonObject;
  const key = JSON.parse(String(metadata.canonicalKey)) as (string | boolean)[];
  // Earlier versions included every context span in a speech key. Model an existing database.
  key[4] = JSON.stringify([recipe.sessionId, first.rawRecords.map((r, i) => [r.id, 0, doc.turns[i]!.content.length, doc.turns[i]!.content])]);
  await opts.store.applyConsolidationWrite({ ...saved, metadata: { ...saved.metadata, fact: { ...metadata, canonicalKey: JSON.stringify(key) } } });
  await ingestMemoryConversation(doc, { ...opts, factWriter: async w => ({ facts: [speechFact(cite(w.sources[1]!))] }) });
  const speech = (await opts.store.list()).filter(r => r.metadata?.fact);
  expect(speech.map(r => r.id)).toEqual([saved.id]);
  expect(speech[0]?.metadata?.fact).toMatchObject({ sourceTurnIds: [question.turnId, recommendation.turnId] });
});

// Measured on the pre-opt-in implementation (fleet-snap/next) with this exact fixture.
// The stored subject now comes from the resolved participant, so the proposal's subject accessor is read once less than before.
const LEGACY_OFF_READS = { subject: 4, relation: 3, writer: 1, timeout: 2 };
function recommended(...supports: ReturnType<typeof cite>[]) {
  return { ...speechFact(...supports), relation: "assistant_recommended" };
}

type Docs = readonly Parameters<typeof ingestMemoryConversation>[0][];
// Separate stores so one mode cannot satisfy the other by deduplication. User-visible facts and raw
// turns are compared byte for byte; speech records are reported separately.
async function onOff(docs: Docs, writer: ConversationFactWriter) {
  const run = async (assistantStatements: boolean) => {
    const store = new InMemoryMemoryStore({ embedder: null });
    for (const doc of docs) await ingestMemoryConversation(doc, { store, factWriter: writer, assistantStatements, factWindows: undefined }); // W-ON-1: legacy single window
    const all = await store.list();
    const ids = new Map<string, string>();
    const name = (records: readonly MemoryRecord[]) => JSON.stringify(records).replace(/mem_[0-9a-f-]{36}/g, id => {
      if (!ids.has(id)) ids.set(id, `id${ids.size}`);
      return ids.get(id)!;
    });
    const base = all.filter(r => !isSpeech(r));
    const raw = name(base.filter(r => !r.metadata?.fact));
    return { raw, user: name(base.filter(r => r.metadata?.fact)), speech: name(all.filter(isSpeech)) };
  };
  const off = await run(false), on = await run(true);
  expect(on.raw).toBe(off.raw);
  expect(off.speech).toBe("[]");
  return [off, on] as const;
}

it("AAF-12 tea, assistant recommends coffee, user agrees: ON user facts and supersession equal OFF, plus one recommendation", async () => {
  const writer: ConversationFactWriter = async w => {
    const user = w.sources.at(-1)!;
    const object = w.sources.length === 1 ? "tea" : "coffee";
    const preference = { ...proposal(w).facts[0]!, object, content: `Alex prefers ${object}.`, supports: [cite(user)] };
    const assistant = w.sources.find(s => s.role === "assistant");
    return { facts: [preference, ...(assistant ? [recommended(cite(assistant))] : [])] };
  };
  const docs = [{ ...recipe, turns: [turn("user", 0, "I prefer tea.")] },
    { ...recipe, turns: [turn("assistant", 1, "I recommend coffee."), turn("user", 2, "Yes, I prefer coffee.")] }];
  const [off, on] = await onOff(docs, writer);
  expect(on.user).toBe(off.user);
  // Legacy behaviour from the user's own words: coffee supersedes tea in both modes.
  expect(JSON.parse(off.user)).toMatchObject([
    { metadata: { fact: { object: "tea", validity: { valueKey: '["tea",false]', closureReason: "update" } } } },
    { metadata: { fact: { object: "coffee", validity: { valueKey: '["coffee",false]' } } } }]);
  const speech = JSON.parse(on.speech);
  expect(speech).toHaveLength(1);
  expect(speech[0]).toMatchObject({ kind: "semantic", content: "Assistant (2023-05-02) said: I recommend coffee.",
    metadata: { source: { speaker: "a", turnId: "t1" }, fact: { subject: "assistant", relation: "assistant_recommended",
      object: "I recommend coffee.", sourceTurnIds: ["t1"] } } });
  expect(speech[0].metadata.fact).not.toHaveProperty("validity");
});

it.each([
  ["unrelated birthday", ["My birthday is May 5."], "birthday", "May 5"],
  ["explicit correction", ["My birthday is May 5.", "Actually, my birthday is May 6."], "birthday", "May 6"]
] as const)("AAF-13 %s beside noncontributing assistant context equals OFF", async (_name, userTexts, attribute, value) => {
  const writer: ConversationFactWriter = async w => {
    const user = [...w.sources].reverse().find(s => s.role === "user")!;
    const object = /May \d/.exec(user.content)![0];
    return { facts: [{ subject: "Alex", subjectId: "u", kind: "semantic", relation: `state:${attribute}`, object,
      content: `Alex's birthday is ${object}.`, assertionStatus: user.content.startsWith("Actually") ? "corrected" : "asserted",
      negated: false, event: false, supports: [cite(user)] }, speechFact(cite(w.sources.at(-1)!))] };
  };
  const docs = userTexts.map((text, i) => ({ ...recipe,
    turns: [turn("user", i * 2, text), turn("assistant", i * 2 + 1, "Thanks for telling me.")] }));
  const [off, on] = await onOff(docs, writer);
  expect(on.user).toBe(off.user);
  expect(JSON.parse(on.user).at(-1)).toMatchObject({ metadata: { fact: { subject: "Alex", object: value } } });
  expect(JSON.parse(on.speech).map((r: MemoryRecord) => r.content)).toEqual(userTexts.map((_t, i) =>
    `Assistant (2023-05-0${i * 2 + 2}) said: Thanks for telling me.`));
});

it("ON vs OFF user facts are byte-identical over a mixed fixture set, including misleading assistant-cited proposals", async () => {
  const writer: ConversationFactWriter = async w => {
    const all = w.sources.map(s => cite(s));
    const user = w.sources.filter(s => s.role === "user"), assistant = w.sources.filter(s => s.role === "assistant");
    const base = proposal(w).facts[0]!;
    return { facts: [
      { ...base, object: "coffee", content: "Alex prefers coffee.", supports: all },
      ...(user.length ? [{ ...base, object: "jasmine", content: "Alex prefers jasmine.", supports: [cite(user.at(-1)!)] }] : []),
      ...(assistant.length ? [{ ...base, object: "Oolong", content: "Alex prefers Oolong.", supports: [cite(assistant[0]!)] }] : []),
      { subject: "Alex", subjectId: "u", kind: "semantic", relation: "owns", object: "a bike", content: "Alex owns a bike.",
        assertionStatus: "asserted", negated: false, event: false, supports: all },
      ...assistant.map(s => speechFact(cite(s))), ...user.map(s => speechFact(cite(s)))
    ] };
  };
  const docs = [
    { ...recipe, turns: [turn("user", 0, "I prefer tea. You want some?"), turn("assistant", 1, "I recommend coffee.")] },
    { ...recipe, turns: [turn("assistant", 2, "Would you like Oolong?"), turn("user", 3, "Yes, I prefer coffee.")] },
    { ...recipe, turns: [turn("assistant", 4, "Actually, Alex prefers Oolong.")] },
    { ...recipe, turns: [turn("user", 5, "I prefer coffee huh"), turn("assistant", 6, "I spoke to Cmdr. Morgan yesterday.")] },
    { ...recipe, turns: [turn("user", 7, "I do not own a bike."), turn("assistant", 8, "Noted.")] }
  ];
  const [off, on] = await onOff(docs, writer);
  expect(JSON.parse(off.user).length).toBeGreaterThan(3);
  expect(on.user).toBe(off.user);
  // Speech never comes from a user turn and never carries user-state validity.
  for (const record of JSON.parse(on.speech) as MemoryRecord[]) {
    expect(record.metadata?.source).toMatchObject({ speaker: "a" });
    expect(record.metadata?.fact).not.toHaveProperty("validity");
  }
});

it("AAF-14 OFF reads writer-output and option accessors exactly as legacy and stores the same bytes", async () => {
  const doc = { ...recipe, turns: [turn("user", 0, "I prefer coffee."), recommendation] };
  const reads = { subject: 0, relation: 0, writer: 0, timeout: 0 };
  const run = async (counted: boolean) => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const writer: ConversationFactWriter = async w => {
      const fact: Record<string, unknown> = { ...proposal(w).facts[0]!, supports: [cite(w.sources[0]!)] };
      if (counted) {
        const { subject, relation } = fact;
        Object.defineProperty(fact, "subject", { enumerable: true, get: () => (++reads.subject, subject) });
        Object.defineProperty(fact, "relation", { enumerable: true, get: () => (++reads.relation, relation) });
      }
      return { facts: [fact] };
    };
    const opts: MemoryConversationOptions = counted ? Object.defineProperties({ store } as MemoryConversationOptions, {
      factWriter: { enumerable: true, get: () => (++reads.writer, writer) },
      factTimeoutMs: { enumerable: true, get: () => (++reads.timeout, 1500) }
    }) : { store, factWriter: writer, factTimeoutMs: 1500 };
    await ingestMemoryConversation(doc, opts);
    return normalized(await store.list());
  };
  const plain = await run(false);
  expect(await run(true)).toBe(plain);
  // Counts of the legacy (pre-opt-in) implementation on this fixture.
  expect(reads).toEqual(LEGACY_OFF_READS);
});

it.each([
  ["AAF-8 declarative-form question after a statement", "I recommend coffee. You want some?", "I recommend coffee.", true],
  ["AAF-8 the question itself", "I recommend coffee. You want some?", "You want some?", false],
  ["AAF-3 unlisted title before a name", "I spoke to Cmdr. Morgan yesterday.", "I spoke to Cmdr.", false],
  ["AAF-3 short title before a name", "We met Capt. Reyes at noon.", "We met Capt.", false],
  ["AAF-3 the complete sentence with that title", "I spoke to Cmdr. Morgan yesterday.", "I spoke to Cmdr. Morgan yesterday.", true],
  ["AAF-3 a valid proper-noun continuation", "I recommend Oolong. Jasmine is another option.", "I recommend Oolong.", true]
] as const)("assistant pass boundary: %s", async (_name, content, quote, accepted) => {
  const opts = options(async w => ({ facts: [speechFact(cite(w.sources[0]!, quote))] }));
  const { factRecords } = await ingestMemoryConversation({ ...recipe, turns: [turn("assistant", 1, content)] }, opts);
  expect(factRecords.map(r => r.content)).toEqual(accepted ? [`Assistant (2023-05-02) said: ${quote}`] : []);
});

it("AAF-8 user turn with a declarative-form question gives the same user fact ON and OFF", async () => {
  const doc = { ...recipe, turns: [turn("user", 0, "I prefer coffee. You want some?")] };
  const [off, on] = await onOff([doc], async w => ({ facts: [{ ...proposal(w).facts[0]!, supports: [cite(w.sources[0]!, "I prefer coffee.")] }] }));
  expect(on.user).toBe(off.user);
  expect(JSON.parse(on.user)).toMatchObject([{ metadata: { fact: { object: "coffee" } } }]);
});

it("ON user pass reads writer output exactly as OFF, accessors included", async () => {
  const reads: number[] = [];
  const writer: ConversationFactWriter = async w => {
    if (w.assistantStatements === true) return { facts: [] };
    const fact = { ...proposal(w).facts[0]! } as Record<string, unknown>;
    Object.defineProperty(fact, "subject", { enumerable: true, get: () => { reads.push(1); return "Alex"; } });
    return { facts: [fact, { ...proposal(w).facts[0]!, object: "tea", content: "Alex prefers tea." }] };
  };
  const counts: number[] = [];
  const results: string[] = [];
  for (const assistantStatements of [false, true]) {
    reads.length = 0;
    const { factRecords } = await ingestMemoryConversation({ ...recipe, turns: [turn("user", 0, "I prefer coffee or tea.")] },
      { store: new InMemoryMemoryStore({ embedder: null }), factWriter: writer, assistantStatements });
    counts.push(reads.length); results.push(normalized(factRecords));
  }
  expect(counts[1]).toBe(counts[0]);
  expect(results[1]).toBe(results[0]);
});

it("the assistant pass never relabels or recommends from a mislabeled statement", async () => {
  const opts = options(async w => ({ facts: [recommended(cite(w.sources[0]!))] }));
  const { factRecords } = await ingestMemoryConversation({ ...recipe, turns: [turn("assistant", 1, "Oolong is a tea.")] }, opts);
  expect(factRecords).toMatchObject([{ metadata: { fact: { subject: "assistant", relation: "assistant_said" } } }]);
});

it.each([
  ["Pres.", "I met Pres. Lincoln yesterday.", "I met Pres."],
  ["Supt.", "I spoke to Supt. Hill today.", "I spoke to Supt."],
  ["Brig.", "We saw Brig. Smith at noon.", "We saw Brig."],
  ["negative inverted question", "Shouldn't you try Oolong.", "Shouldn't you try Oolong."]
])("assistant pass stores nothing for a %s fragment or question", async (_name, content, quote) => {
  const opts = options(async w => ({ facts: [speechFact(cite(w.sources[0]!, quote))] }));
  const { factRecords } = await ingestMemoryConversation({ ...recipe, turns: [turn("assistant", 1, content)] }, opts);
  expect(factRecords).toEqual([]);
});

it("one assistant span has one identity whatever relation the writer labels", async () => {
  const opts = options(async w => ({ facts: [speechFact(cite(w.sources[0]!)), recommended(cite(w.sources[0]!))] }));
  const doc = { ...recipe, turns: [recommendation] };
  await ingestMemoryConversation(doc, opts);
  await ingestMemoryConversation(doc, opts);
  const speech = (await opts.store.list()).filter(isSpeech);
  expect(speech.map(r => (r.metadata?.fact as { relation: string }).relation)).toEqual(["assistant_recommended"]);
});

it("a historical assistant turn is not re-quoted as new speech", async () => {
  const opts = options(async w => ({ facts: [speechFact(...w.sources.filter(s => s.role === "assistant").map(s => cite(s)))] }));
  await ingestMemoryConversation({ ...recipe, turns: [recommendation] }, opts);
  const later = await ingestMemoryConversation({ ...recipe, turns: [turn("assistant", 2, "Jasmine is nice too.")] }, opts);
  expect(later.factRecords).toEqual([]);
  expect((await opts.store.list()).filter(isSpeech).map(r => r.content)).toEqual(["Assistant (2023-05-02) said: I recommend Oolong."]);
});

it("ON keeps OFF user facts and raw turns when the import or stored records carry unrelated non-plain fields", async () => {
  const doc = { ...recipe, importedAt: new Date(0), turns: [turn("user", 0, "I prefer coffee.")] };
  const [off, on] = await onOff([doc], async w => proposal(w));
  expect(on.user).toBe(off.user);
  expect(JSON.parse(on.user)).toHaveLength(1);
  // A store that decorates records with a Date: the user pass reads the same records as OFF.
  for (const assistantStatements of [false, true]) {
    const inner = new InMemoryMemoryStore({ embedder: null });
    const store = Object.assign(Object.create(inner), {
      list: async (...args: Parameters<typeof inner.list>) => (await inner.list(...args)).map(r => ({ ...r, loadedAt: new Date(0) })),
      put: async (...args: Parameters<typeof inner.put>) => ({ ...await inner.put(...args), loadedAt: new Date(0) })
    }) as InMemoryMemoryStore;
    const { factRecords } = await ingestMemoryConversation(doc, { store, factWriter: async w => proposal(w), assistantStatements });
    expect(factRecords).toHaveLength(1);
  }
});

// r6: the ON user pass is the OFF code path; all hardening and failure handling belongs to the assistant pass.
// Receipts, raw turns and user facts are compared byte for byte (speech records are reported separately).
async function onOffReceipts(docs: Docs, writer: ConversationFactWriter, makeStore = () => new InMemoryMemoryStore({ embedder: null })) {
  const run = async (assistantStatements: boolean) => {
    const store = makeStore(), receipts: unknown[] = [];
    for (const doc of docs) {
      const { rawRecords, factRecords } = await ingestMemoryConversation(doc, { store, factWriter: writer, assistantStatements, factWindows: undefined }); // W-ON-1: legacy single window
      receipts.push({ rawRecords, factRecords: factRecords.filter(r => !isSpeech(r)) });
    }
    const all = await store.list(), ids = new Map<string, string>();
    const name = (value: unknown) => JSON.stringify(value).replace(/mem_[0-9a-f-]{36}/g, id => {
      if (!ids.has(id)) ids.set(id, `id${ids.size}`);
      return ids.get(id)!;
    });
    return { receipts: name(receipts), stored: name(all.filter(r => !isSpeech(r))), speech: all.filter(isSpeech) };
  };
  const off = await run(false), on = await run(true);
  expect(on.receipts).toBe(off.receipts);
  expect(on.stored).toBe(off.stored);
  expect(off.speech).toEqual([]);
  return [off, on] as const;
}
const userTurn = () => turn("user", 0, "I prefer coffee.");
// A user preference citing the submitted user turn, whatever else the window holds.
function userProposal(w: ConversationFactInput) {
  const user = w.sources.find(s => s.role === "user")!;
  return { facts: [{ ...proposal(w).facts[0]!, object: "coffee", content: "Alex prefers coffee.", supports: [cite(user)] }] };
}
class TurnRecord {
  constructor(readonly turnId: string, readonly turnIndex: number, readonly role: "user", readonly speaker: string, readonly content: string,
    readonly timestamp: string) {}
}

it.each([
  ["a turn with receivedAt: new Date()", { ...recipe, turns: [{ ...userTurn(), receivedAt: new Date(0) }] }],
  ["a turn with metadata: new Map()", { ...recipe, turns: [{ ...userTurn(), metadata: new Map([["k", "v"]]) }] }],
  ["a class-instance turn", { ...recipe, turns: [new TurnRecord("t0", 0, "user", "u", "I prefer coffee.", "2023-05-01T10:00:00Z")] }],
  ["a binding with an extra Date field", { ...recipe, binding: { ...recipe.binding, boundAt: new Date(0) }, turns: [userTurn()] }],
  ["an unread getter on a turn", { ...recipe, turns: [Object.defineProperty(userTurn(), "audit", { enumerable: true, get: () => "unread" })] }]
])("AAF-15 ON imports exactly what OFF imports for %s", async (_name, doc) => {
  const [off] = await onOffReceipts([doc as Docs[number]], async w => proposal(w));
  expect(JSON.parse(off.stored).filter((r: MemoryRecord) => r.metadata?.fact)).toHaveLength(1);
});

it.each([
  ["eventTime null", (f: Record<string, unknown>) => ({ facts: [{ ...f, eventTime: null }] })],
  ["a string eventTime", (f: Record<string, unknown>) => ({ facts: [{ ...f, eventTime: "yesterday" }] })],
  ["an eventTime with extra fields", (f: Record<string, unknown>) => ({ facts: [{ ...f, eventTime: { recordId: (f.supports as { recordId: string }[])[0]!.recordId, phrase: "today", extra: 1 } }] })],
  ["more than MAX candidates with invalid leading entries", (f: Record<string, unknown>) => ({ facts: [...Array(8).fill({ subject: "Alex" }), f] })],
  ["a string response near the cap", (f: Record<string, unknown>) => JSON.stringify({ facts: [f] }).padEnd(32_050, " ")],
  ["a subject getter", (f: Record<string, unknown>) => {
    const copy = { ...f };
    Object.defineProperty(copy, "subject", { enumerable: true, get: () => "Alex" });
    return { facts: [copy] };
  }]
] as const)("AAF-16 ON user facts equal OFF for writer output with %s", async (_name, shape) => {
  await onOffReceipts([{ ...recipe, turns: [userTurn()] }], async w => shape(proposal(w).facts[0]!) as never);
});

it("AAF-17 a writer that throws on the speech prompt leaves the ON receipt and user facts equal to OFF", async () => {
  const doc = { ...recipe, turns: [userTurn(), recommendation] };
  const [, on] = await onOffReceipts([doc], async w => {
    if (w.assistantStatements === true) throw new Error("speech writer failed");
    return userProposal(w);
  });
  expect(JSON.parse(on.receipts)[0].factRecords).toHaveLength(1);
});

it("AAF-17 a store put error on a speech record leaves the ON receipt and user facts equal to OFF", async () => {
  const doc = { ...recipe, turns: [userTurn(), recommendation] };
  const makeStore = () => {
    const inner = new InMemoryMemoryStore({ embedder: null });
    return Object.assign(Object.create(inner), {
      put: async (...args: Parameters<typeof inner.put>) => {
        if (String(args[0].content).startsWith("Assistant")) throw new Error("speech put failed");
        return inner.put(...args);
      }
    }) as InMemoryMemoryStore;
  };
  const [, on] = await onOffReceipts([doc], async w => w.assistantStatements === true
    ? { facts: [recommended(cite(w.sources.find(s => s.role === "assistant")!))] } : userProposal(w), makeStore);
  expect(on.speech).toEqual([]);
  expect(JSON.parse(on.receipts)[0].factRecords).toHaveLength(1);
});

it.each([
  ["Lieut. before a name", "I spoke to Lieut. Dan yesterday.", "I spoke to Lieut.", false],
  ["Comdr. before a name", "We met Comdr. Morgan at noon.", "We met Comdr.", false],
  ["Brigdr. before a name", "I said Brigdr. Lee approved it.", "I said Brigdr.", false],
  ["the valid proper-noun continuation", "I recommend Oolong. Jasmine is another option.", "I recommend Oolong.", true]
] as const)("A/AAF-3 an abbreviation-shaped token before a capitalized word: %s", async (_name, content, quote, accepted) => {
  const opts = options(async w => w.assistantStatements === true ? { facts: [speechFact(cite(w.sources[0]!, quote))] } : { facts: [] });
  const { factRecords } = await ingestMemoryConversation({ ...recipe, turns: [turn("assistant", 1, content)] }, opts);
  expect(factRecords.map(r => r.content)).toEqual(accepted ? [`Assistant (2023-05-02) said: ${quote}`] : []);
});

it.each([
  ["a negated recommendation", "I don't recommend coffee after 6pm.", "assistant_said"],
  ["a never-suggest", "I would never suggest coffee after 6pm.", "assistant_said"],
  ["a reported second-person suggestion", "You suggested tea earlier.", "assistant_said"],
  ["a reported third-person recommendation", "They recommend tea for sleep.", "assistant_said"],
  ["a first-person affirmative recommendation", "I recommend Oolong.", "assistant_recommended"],
  ["a first-person plural suggestion", "We suggest a short walk.", "assistant_recommended"],
  ["an embedded first-person recommendation", "You asked whether I recommend Oolong.", "assistant_said"],
  ["a negated embedding", "I don't think I would recommend coffee late.", "assistant_said"],
  ["a second sentence that recommends", "Oolong is a tea. I recommend it.", "assistant_recommended"]
] as const)("AAF-18 relation for %s", async (_name, content, relation) => {
  const opts = options(async w => w.assistantStatements === true ? { facts: [recommended(cite(w.sources[0]!))] } : { facts: [] });
  const { factRecords } = await ingestMemoryConversation({ ...recipe, turns: [turn("assistant", 1, content)] }, opts);
  expect(factRecords).toMatchObject([{ metadata: { fact: { subject: "assistant", relation } } }]);
});

it("the assistant pass skips class-instance records whose getters it cannot see, without running them", async () => {
  const store = new InMemoryMemoryStore({ embedder: null });
  const { rawRecords } = await ingestMemoryConversation({ ...recipe, turns: [recommendation] }, { store });
  const get = vi.fn();
  class Wrapped { constructor(readonly id: string, readonly content: string, readonly metadata: unknown) {} get extra() { get(); return 1; } }
  const records = rawRecords.map(r => Object.assign(new Wrapped(r.id, r.content, r.metadata), r)) as unknown as MemoryRecord[];
  const result = await writeAcceptedConversationFacts(records, { store, assistantStatements: true,
    factWriter: async w => w.assistantStatements === true ? { facts: [recommended(cite(w.sources[0]!))] } : { facts: [] } });
  expect(result).toEqual([]);
  expect(get).not.toHaveBeenCalled();
});

// r7 AAF-20: a store whose records carry an embedding vector (the embedder-backed configuration) is plain data to the
// speech pass; only an accessor on a field the pass reads disables it.
function decoratedStore(decorate: (record: MemoryRecord) => MemoryRecord) {
  const inner = new InMemoryMemoryStore({ embedder: null });
  return Object.assign(Object.create(inner), {
    list: async (...args: Parameters<typeof inner.list>) => (await inner.list(...args)).map(decorate),
    put: async (...args: Parameters<typeof inner.put>) => decorate(await inner.put(...args))
  }) as InMemoryMemoryStore;
}
const speechWriter: ConversationFactWriter = async w => w.assistantStatements === true
  ? { facts: [recommended(cite(w.sources.find(s => s.role === "assistant")!))] } : { facts: [] };

it.each([
  ["a Float32Array embedding", () => new Float32Array([0.25, -0.5, 1])],
  ["a Uint8Array embedding", () => new Uint8Array([1, 2, 3])],
  ["a Buffer embedding", () => Buffer.from([1, 2, 3])],
  ["a DataView embedding", () => new DataView(new ArrayBuffer(4))]
] as const)("AAF-20 an embedder-backed store with %s stores the expected assistant_said record", async (_name, vector) => {
  const store = decoratedStore(r => ({ ...r, embedding: vector() }) as MemoryRecord);
  const { factRecords } = await ingestMemoryConversation({ ...recipe, turns: [turn("assistant", 1, "Oolong is a tea.")] },
    { store, factWriter: speechWriter, assistantStatements: true });
  expect(factRecords).toMatchObject([{ content: "Assistant (2023-05-02) said: Oolong is a tea.",
    metadata: { fact: { subject: "assistant", relation: "assistant_said" } } }]);
  expect((await store.list()).filter(isSpeech)).toHaveLength(1);
});

it("AAF-20 an embedding vector on the submitted records does not skip the speech pass", async () => {
  const store = new InMemoryMemoryStore({ embedder: null });
  const { rawRecords } = await ingestMemoryConversation({ ...recipe, turns: [recommendation] }, { store });
  const records = rawRecords.map(r => ({ ...r, embedding: new Float32Array([0.5, 0.5]) })) as MemoryRecord[];
  const result = await writeAcceptedConversationFacts(records, { store, assistantStatements: true, factWriter: speechWriter });
  expect(result).toMatchObject([{ metadata: { fact: { subject: "assistant", relation: "assistant_recommended" } } }]);
});

it.each([
  ["content", (r: MemoryRecord, get: () => void) => {
    const copy = { ...r };
    return Object.defineProperty(copy, "content", { enumerable: true, get: () => { get(); return r.content; } });
  }],
  ["metadata.source", (r: MemoryRecord, get: () => void) => {
    const metadata = { ...r.metadata };
    Object.defineProperty(metadata, "source", { enumerable: true, get: () => { get(); return r.metadata?.source; } });
    return { ...r, metadata };
  }],
  ["metadata.source.role", (r: MemoryRecord, get: () => void) => {
    const source = { ...(r.metadata?.source as object) };
    const role = (r.metadata?.source as { role: string }).role;
    Object.defineProperty(source, "role", { enumerable: true, get: () => { get(); return role; } });
    return { ...r, metadata: { ...r.metadata, source } };
  }]
] as const)("AAF-20 a real accessor on the read field %s still disables the speech pass, unrun", async (_name, wrap) => {
  // The user pass is the OFF path and may read the accessor; the speech pass must add no read and no record.
  const run = async (assistantStatements: boolean) => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const { rawRecords } = await ingestMemoryConversation({ ...recipe, turns: [recommendation] }, { store });
    const get = vi.fn();
    const records = rawRecords.map(r => wrap({ ...r, embedding: new Float32Array([1]) } as MemoryRecord, get) as MemoryRecord);
    const result = await writeAcceptedConversationFacts(records, { store, assistantStatements, factWriter: speechWriter });
    return { result, reads: get.mock.calls.length, speech: (await store.list()).filter(isSpeech) };
  };
  const off = await run(false), on = await run(true);
  expect(on.result).toEqual([]);
  expect(on.speech).toEqual([]);
  expect(on.reads).toBe(off.reads);
});

// r7 AAF-21: when a later speech put throws, the receipt reports exactly the speech records the store holds.
it("AAF-21 the second of two speech puts throws: receipt speech records equal the stored ones", async () => {
  const inner = new InMemoryMemoryStore({ embedder: null });
  let speechPuts = 0;
  const store = Object.assign(Object.create(inner), {
    put: async (...args: Parameters<typeof inner.put>) => {
      if (String(args[0].content).startsWith("Assistant") && ++speechPuts === 2) throw new Error("second speech put failed");
      return inner.put(...args);
    }
  }) as InMemoryMemoryStore;
  const turns = [turn("assistant", 1, "Oolong is a tea."), turn("assistant", 2, "I recommend Oolong.")];
  const { factRecords } = await ingestMemoryConversation({ ...recipe, turns }, { store, assistantStatements: true,
    factWriter: async w => w.assistantStatements === true
      ? { facts: w.sources.filter(s => s.role === "assistant").map(s => speechFact(cite(s))) } : { facts: [] } });
  expect(speechPuts).toBe(2);
  const stored = (await store.list()).filter(isSpeech);
  expect(stored).toHaveLength(1);
  expect(factRecords.filter(isSpeech)).toEqual(stored);
});

it("AAF-21 the second of two speech puts stores its record and then throws: the receipt still equals the store", async () => {
  const inner = new InMemoryMemoryStore({ embedder: null });
  let speechPuts = 0;
  const store = Object.assign(Object.create(inner), {
    put: async (...args: Parameters<typeof inner.put>) => {
      const saved = await inner.put(...args);
      if (String(args[0].content).startsWith("Assistant") && ++speechPuts === 2) throw new Error("acknowledgement lost");
      return saved;
    }
  }) as InMemoryMemoryStore;
  const turns = [turn("assistant", 1, "Oolong is a tea."), turn("assistant", 2, "I recommend Oolong.")];
  const { factRecords } = await ingestMemoryConversation({ ...recipe, turns }, { store, assistantStatements: true,
    factWriter: async w => w.assistantStatements === true
      ? { facts: w.sources.filter(s => s.role === "assistant").map(s => speechFact(cite(s))) } : { facts: [] } });
  const stored = (await store.list()).filter(isSpeech);
  expect(stored).toHaveLength(2);
  expect(factRecords.filter(isSpeech)).toEqual(stored);
});

// W-ON-1: with the option absent the assistant pass runs; an own data false is the opt-out.
it("DEFAULT_ON_ABSENT_RUNS_THE_ASSISTANT_PASS_AND_OWN_FALSE_OPTS_OUT", async () => {
  const run = async (extra: object) => {
    const { assistantStatements: _on, ...rest } = options(async w => ({ facts: [...proposal(w).facts, recommended(cite(w.sources.at(-1)!))] }));
    return (await ingestMemoryConversation({ ...recipe, turns: [recommendation] }, { ...rest, ...extra })).factRecords;
  };
  expect(await run({})).toHaveLength(1);
  expect(await run({ assistantStatements: false })).toHaveLength(0);
});
