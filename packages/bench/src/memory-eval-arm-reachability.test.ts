import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_EMBEDDING_WEIGHT,
  DEFAULT_MEMORY_JOIN_COMPLETION,
  DEFAULT_MEMORY_RANK_RESOLUTION
} from "@omega/core";

import { armFlags, armFlagUsage } from "./memory-eval-flags.js";
import { evalRetrievalPolicy, evalStoreOptions, systemUnderTest, type RunOptions } from "./memory-eval-run.js";

/**
 * EVERY FIELD ON `MemoryRetrievalPolicy` MUST BE SETTABLE FROM THE EVAL HARNESS.
 *
 * `packages/core/src/memory-retrieval-policy-reachability.test.ts` holds the other half of this
 * promise: every field must be READ by the search path. Both halves are needed and only one existed.
 *
 * The half that was missing cost this program a shipped regression it could not attribute.
 * `joinCompletion` ships `DEFAULT_MEMORY_JOIN_COMPLETION = true` and costs LongMemEval `s`
 * `recall_all@5` **−0.2005** (b=93, c=9, exact McNemar p=9.98e-19) at the arm that ships. The lane
 * that measured it could not close its own attribution through the published runner, and wrote:
 *
 *   > *"A `memory-eval-cli.ts` run at `97a9e335` with `--retrieval-join off` would close it, and no
 *   > such flag exists: `joinCompletion` is not reachable from the published runner's CLI at all. That
 *   > is its own gap — the mechanism that costs a fifth of `@5` cannot be turned off by the harness
 *   > every published number comes from."*
 *
 * It was not one flag. Counted at `e08e9c5c`, the harness could set **3 of the 20 policy fields** —
 * `mode`, `strategy`, `termSpecificity` — and **15 of the other 17 should have been reachable and were
 * not** (the two exceptions were waivers: `includeDiagnostics`, below, and `legInterleave`, which now
 * has a flag). Among the 15: both fields that ship ON (`joinCompletion`, `rankResolution`) and every
 * additive-law coefficient. Store-side,
 * `embeddingWeight` — whose entire published LongMemEval column was produced by editing the constant in
 * a second worktree — had no flag either.
 *
 * CORRECTION TO THIS LANE'S OWN COMMIT MESSAGE. `eb368d4c` says "TWELVE of the twenty"; the count is
 * **15**, produced by the expression in `JOIN-DEFAULT-2026-07-29.md` §1 rather than by hand. The
 * commit cannot be amended, so the wrong number is corrected here and on that page instead of being
 * left to be quoted.
 *
 * A DEFAULT THE HARNESS CANNOT SET IS A DEFAULT NOBODY CAN DEFEND: every published number carries it,
 * no published number isolates it, and an outside re-run cannot reproduce the arm at all.
 *
 * This test is DYNAMIC where it can be. For each field it runs the real `armFlags` parser over a real
 * argv and asserts the real `evalRetrievalPolicy` carries the value. A static "the name appears in the
 * file" check would pass on a field mentioned only in a comment, which is the failure mode of every
 * check of this shape.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
// `MemoryRetrievalPolicy` moved to `@omega/memory` (the package extraction): the
// canonical declaration is the package's types.ts; core re-exports it.
const CORE_TYPES = join(HERE, "..", "..", "memory", "src", "types.ts");

const BASE: RunOptions = {
  datasetRoot: "",
  cutoffs: [1, 5, 10, 50],
  graph: true,
  retrievalMode: "hybrid",
  judgeRuns: 1,
  contextK: 20,
  concurrency: 1,
  runId: "arm-reachability"
};

/**
 * For each policy field: the argv that sets it, and what the policy must then carry.
 *
 * Adding a field to `MemoryRetrievalPolicy` without adding a row here FAILS the first test below. That
 * is the point — the type declaration is a promise to a caller, and a harness that cannot express the
 * arm cannot defend the default.
 */
const SETTABLE: ReadonlyArray<{ field: string; argv: readonly string[]; expected: unknown }> = [
  { field: "mode", argv: [], expected: "hybrid" },
  { field: "answerFromRecalledEvidence", argv: ["--answer-from-recalled-evidence", "on"], expected: true },
  { field: "episodicContext", argv: ["--episodic-context", "on"], expected: true },
  { field: "preferenceIntent", argv: ["--preference-intent", "on"], expected: true },
  { field: "contextKeys", argv: ["--context-keys", "on"], expected: true },
  { field: "queryCenteredWindow", argv: ["--query-centered-window", "on"], expected: true },
  { field: "recencyFromValidTime", argv: ["--recency-from-valid-time", "on"], expected: true },
  { field: "budgetFirstRecall", argv: ["--budget-first-recall", "on"], expected: true },
  { field: "reasonOverMemories", argv: ["--reason-over-memories", "question-type"], expected: "question-type" },
  { field: "preferenceAnswerContract", argv: ["--preference-answer-contract", "on"], expected: true },
  { field: "derivedNotes", argv: ["--derived-notes", "on"], expected: true },
  { field: "jointAnswerSupport", argv: ["--joint-answer-support", "on"], expected: true },
  { field: "preferenceProfile", argv: ["--preference-profile", "on"], expected: true },
  { field: "sessionGroupedContext", argv: ["--session-grouped-context", "on"], expected: true },
  { field: "recordTimes", argv: ["--record-times", "on"], expected: true },
  { field: "aggregateExpansion", argv: ["--aggregate-expansion", "on"], expected: true },
  { field: "predicatePairRecall", argv: ["--predicate-pair-recall", "on"], expected: true },
  { field: "eventRangeExecute", argv: ["--event-range-execute", "on"], expected: true },
  { field: "keywordStem", argv: ["--keyword-stem", "on"], expected: true },
  { field: "queryMorphology", argv: ["--query-morphology", "on"], expected: true },
  { field: "replyQueryGate", argv: ["--reply-query-gate", "on"], expected: true },
  { field: "turnNeighbours", argv: ["--turn-neighbours", "2"], expected: 2 },
  { field: "sessionSummaries", argv: ["--session-summaries", "on"], expected: true },
  { field: "decayWeight", argv: ["--retrieval-weight", "decayWeight=0.25"], expected: 0.25 },
  { field: "gistBlend", argv: ["--gist-blend", "on"], expected: true },
  { field: "factSourceFusion", argv: ["--fact-source-fusion", "on"], expected: true },
  { field: "factAugmentedKey", argv: ["--fact-augmented-key", "on"], expected: true },
  { field: "selectionNoPad", argv: ["--selection-no-pad", "on"], expected: true },
  { field: "supersessionDemotion", argv: ["--supersession-demotion", "on"], expected: true },
  { field: "echoDemotion", argv: ["--echo-demotion", "on"], expected: true },
  { field: "supersessionOrder", argv: ["--supersession-order", "on"], expected: true },
  { field: "strategy", argv: ["--strategy", "focused"], expected: "focused" },
  { field: "termSpecificity", argv: ["--term-specificity"], expected: true },
  { field: "rankResolution", argv: ["--rank-resolution", "off"], expected: false },
  { field: "joinCompletion", argv: ["--join", "off"], expected: false },
  { field: "replyPromotion", argv: ["--reply-promotion", "on"], expected: true },
  { field: "replyPromotionRadius", argv: ["--reply-promotion-radius", "2"], expected: 2 },
  { field: "gistRescue", argv: ["--gist-rescue", "on"], expected: true },
  { field: "gistAnchors", argv: ["--gist-anchors", "2"], expected: 2 },
  { field: "gistCutoff", argv: ["--gist-cutoff", "5"], expected: 5 },
  { field: "gistMargin", argv: ["--gist-margin", "on"], expected: true },
  { field: "answerTimeSelection", argv: ["--answer-time-selection", "on"], expected: true },
  { field: "selectionPool", argv: ["--selection-pool", "25"], expected: 25 },
  { field: "selectionRerank", argv: ["--selection-rerank", "deterministic-v1"], expected: "deterministic-v1" },
  { field: "selectionRerankPool", argv: ["--selection-rerank-pool", "25"], expected: 25 },
  { field: "boundedQueryVariants", argv: ["--bounded-query-variants", "quality"], expected: "quality" },
  { field: "conversationFactValidity", argv: ["--conversation-fact-validity", "history"], expected: "history" },
  { field: "lexicalAssociation", argv: ["--lexical-association", "on"], expected: true },
  { field: "associationAnchors", argv: ["--association-anchors", "4"], expected: 4 },
  { field: "associationPeriod", argv: ["--association-period", "3"], expected: 3 },
  { field: "legInterleave", argv: ["--leg-interleave", "on"], expected: true },
  { field: "rankFusion", argv: ["--rank-fusion", "linear"], expected: "linear" },
  { field: "rankFusionTies", argv: ["--rank-fusion-ties", "competition"], expected: "competition" },
  { field: "keywordWeight", argv: ["--retrieval-weight", "keywordWeight=2.5"], expected: 2.5 },
  { field: "entityWeight", argv: ["--retrieval-weight", "entityWeight=1.5"], expected: 1.5 },
  { field: "tagWeight", argv: ["--retrieval-weight", "tagWeight=0.25"], expected: 0.25 },
  { field: "importanceWeight", argv: ["--retrieval-weight", "importanceWeight=7"], expected: 7 },
  { field: "recencyWeight", argv: ["--retrieval-weight", "recencyWeight=0.5"], expected: 0.5 },
  { field: "exactPhraseWeight", argv: ["--retrieval-weight", "exactPhraseWeight=9"], expected: 9 },
  { field: "minScore", argv: ["--retrieval-weight", "minScore=0.1"], expected: 0.1 },
  { field: "kindBoosts", argv: ["--retrieval-weight", "kindBoosts.semantic=3"], expected: { semantic: 3 } }
];

/**
 * A field may be UNSETTABLE from the harness only with a reason that says why measuring it is
 * meaningless rather than merely unimplemented. "Not wired yet" is a defect; record it as such and keep
 * this red.
 */
const NOT_SETTABLE: ReadonlyArray<{ field: string; reason: string }> = [
  {
    field: "includeDiagnostics",
    reason:
      "A REPORTING field. It attaches per-leg signals to each result and cannot change the returned " +
      "ORDER or the returned SET, so there is no arm to measure: an eval run with it on and one with " +
      "it off produce identical rankings by construction. Turning it on across 122,506-record " +
      "LongMemEval stores would also multiply resident memory for output nothing in the retrieval " +
      "lane reads. Explainability is measured where it is produced, by " +
      "`memory-explain-arithmetic`, not by a recall number."
  }
];

function policyFields(): string[] {
  const source = readFileSync(CORE_TYPES, "utf8");
  const start = source.indexOf("interface MemoryRetrievalPolicy");
  expect(start, "MemoryRetrievalPolicy must exist in @omega/memory's types.ts").toBeGreaterThan(-1);
  const end = source.indexOf("\n}", start);
  const body = source.slice(start, end);
  const fields = [...body.matchAll(/^\s*readonly\s+([A-Za-z][A-Za-z0-9]*)\??:/gm)].map((m) => m[1]!);
  // A drifted regex returning three fields would pass every assertion below vacuously.
  expect(fields.length, "the field regex has drifted; this test would pass vacuously").toBeGreaterThan(15);
  return fields;
}

/** The policy an argv produces through the real parser and the real builder. */
function policyFor(argv: readonly string[]): Record<string, unknown> {
  return evalRetrievalPolicy({ ...BASE, ...armFlags(argv) }) as unknown as Record<string, unknown>;
}

describe("memory-eval arm reachability", () => {
  it.each([
    ["episodicContext", "episodic-context"],
    ["preferenceIntent", "preference-intent"],
    ["contextKeys", "context-keys"],
    ["queryCenteredWindow", "query-centered-window"],
    ["recencyFromValidTime", "recency-from-valid-time"]
  ] as const)("validates and forwards %s on/off while omission stays an absent key", (field, flag) => {
    expect(Object.prototype.hasOwnProperty.call(armFlags([]), field)).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(policyFor([]), field)).toBe(false);
    for (const [value, expected] of [["on", true], ["off", false]] as const) {
      expect(armFlags([`--${flag}`, value])).toEqual({ [field]: expected });
      const policy = policyFor([`--${flag}`, value]);
      expect(Object.prototype.hasOwnProperty.call(policy, field)).toBe(true);
      expect(policy).toEqual({ mode: "hybrid", [field]: expected });
      expect(JSON.parse(JSON.stringify(policy))).toEqual({ mode: "hybrid", [field]: expected });
    }
    expect(armFlagUsage()).toContain(`--${flag} <on|off>`);
    expect(() => armFlags([`--${flag}`])).toThrow(/requires a value/);
    for (const value of ["true", "false", "ON", "", "--join"]) {
      expect(() => armFlags([`--${flag}`, value])).toThrow(/requires a value/);
    }
  });

  it("validates, forwards and fingerprints all bounded query variant arms without changing omission", async () => {
    const { shardFingerprint } = await import("./memory-eval-resume.js");
    const meta = { benchmarkId: "locomo", split: "locomo10", sessionRollup: false } as const;
    const fingerprints = [shardFingerprint(BASE, meta, 1, 0, [])];
    expect(armFlags([])).not.toHaveProperty("boundedQueryVariants");
    expect(evalRetrievalPolicy(BASE)).not.toHaveProperty("boundedQueryVariants");
    expect(systemUnderTest(BASE)).not.toContain("boundedQueryVariants=");
    for (const mode of ["off", "fast", "quality"] as const) {
      const flags = armFlags(["--bounded-query-variants", mode]);
      expect(flags).toEqual({ boundedQueryVariants: mode });
      const options = { ...BASE, ...flags };
      expect(evalRetrievalPolicy(options)).toEqual({ mode: "hybrid", boundedQueryVariants: mode });
      expect(systemUnderTest(options)).toContain(` boundedQueryVariants=${mode}`);
      fingerprints.push(shardFingerprint(options, meta, 1, 0, []));
    }
    expect(new Set(fingerprints).size).toBe(4);
    for (const value of ["on", "FAST", "", "--selection-pool"]) {
      expect(() => armFlags(["--bounded-query-variants", value])).toThrow();
    }
    expect(() => armFlags(["--bounded-query-variants"])).toThrow(/--bounded-query-variants/);
    expect(armFlagUsage()).toContain("--bounded-query-variants <off|fast|quality>");
  });
  it("validates, forwards and fingerprints every conversation fact validity arm without changing omission", async () => {
    const { shardFingerprint } = await import("./memory-eval-resume.js");
    const meta = { benchmarkId: "locomo", split: "locomo10", sessionRollup: false } as const;
    const fingerprints = [shardFingerprint(BASE, meta, 1, 0, [])];
    // Omitted must stay an ABSENT key: the store reads a present key it cannot use as "no preference",
    // not as the shipped `auto`, so `undefined` on the policy would be a different arm.
    expect(armFlags([])).not.toHaveProperty("conversationFactValidity");
    expect(evalRetrievalPolicy(BASE)).not.toHaveProperty("conversationFactValidity");
    expect(systemUnderTest(BASE)).not.toContain("conversationFactValidity=");
    for (const preference of ["auto", "current", "history", "off"] as const) {
      const flags = armFlags(["--conversation-fact-validity", preference]);
      expect(flags).toEqual({ conversationFactValidity: preference });
      const options = { ...BASE, ...flags };
      expect(evalRetrievalPolicy(options)).toEqual({ mode: "hybrid", conversationFactValidity: preference });
      expect(systemUnderTest(options)).toContain(` conversationFactValidity=${preference}`);
      fingerprints.push(shardFingerprint(options, meta, 1, 0, []));
    }
    expect(new Set(fingerprints).size).toBe(5);
    for (const value of ["on", "AUTO", "", "--join"]) {
      expect(() => armFlags(["--conversation-fact-validity", value])).toThrow();
    }
    expect(() => armFlags(["--conversation-fact-validity"])).toThrow(/--conversation-fact-validity/);
    expect(armFlagUsage()).toContain("--conversation-fact-validity <auto|current|history|off>");
  });
  it("forwards and labels learned-v1 while keeping omitted/off arms distinct", () => {
    const flags = armFlags(["--selection-rerank", "learned-v1", "--selection-rerank-pool", "50", "--answer-time-selection", "off"]);
    expect(flags.selectionRerank).toBe("learned-v1");
    expect(evalRetrievalPolicy({ ...BASE, ...flags })).toMatchObject({ selectionRerank: "learned-v1", selectionRerankPool: 50, answerTimeSelection: false });
    expect(systemUnderTest({ ...BASE, ...flags })).toContain("selectionRerank=learned-v1");
    expect(systemUnderTest({ ...BASE, ...flags })).toContain("selectionRerankPool=50");
    expect(armFlags([])).not.toHaveProperty("selectionRerank");
    expect(systemUnderTest(BASE)).not.toContain("selectionRerank=");
    expect(policyFor(["--selection-rerank", "off"])).toHaveProperty("selectionRerank", "off");
    expect(() => armFlags(["--selection-rerank", "learned-v1", "--answer-time-selection", "on"])).toThrow(/cannot compose/);
    for (const value of ["learned-v2", "on", "", "--join"]) expect(() => armFlags(["--selection-rerank", value])).toThrow();
    expect(() => armFlags(["--selection-rerank"])).toThrow();
  });
  it("validates, forwards and labels both source support radii without changing omitted arms", () => {
    for (const radius of [1, 2] as const) {
      const flags = armFlags(["--reply-promotion-radius", String(radius)]);
      expect(flags.replyPromotionRadius).toBe(radius);
      expect(evalRetrievalPolicy({ ...BASE, ...flags }).replyPromotionRadius).toBe(radius);
      expect(systemUnderTest({ ...BASE, ...flags })).toContain(`replyPromotionRadius=${radius}`);
    }
    expect(armFlags([])).not.toHaveProperty("replyPromotionRadius");
    expect(systemUnderTest(BASE)).not.toContain("replyPromotionRadius=");
    for (const value of ["0", "3", "1.5", "NaN", "", "--join"]) {
      expect(() => armFlags(["--reply-promotion-radius", value])).toThrow();
    }
    expect(() => armFlags(["--reply-promotion-radius"])).toThrow();
  });
  it("can set every field MemoryRetrievalPolicy declares", () => {
    const covered = new Set([...SETTABLE.map((e) => e.field), ...NOT_SETTABLE.map((e) => e.field)]);
    const uncovered = policyFields().filter((field) => !covered.has(field));
    expect(
      uncovered,
      "These MemoryRetrievalPolicy fields cannot be set from either memory-eval CLI, so their " +
        "defaults are unmeasurable by the harness every published number comes from. Add a flag in " +
        "memory-eval-flags.ts and a row to SETTABLE, or add a NOT_SETTABLE waiver with a reason that " +
        'is not "not wired yet".'
    ).toEqual([]);
  });

  it("actually sets each one — the flag reaches the policy with the value it names", () => {
    for (const entry of SETTABLE) {
      const policy = policyFor(entry.argv);
      expect(policy, `--${entry.field} produced no key on the policy`).toHaveProperty(entry.field);
      expect(policy[entry.field], `${entry.field} did not carry its flag's value`).toEqual(entry.expected);
    }
  });

  it("OMITS every omitted field — an absent flag is an ABSENT KEY, never `undefined`", () => {
    const policy = policyFor([]);
    // `mode` is the one field the harness always sends, because a retrieval lane must name its mode.
    expect(Object.keys(policy)).toEqual(["mode"]);
    for (const key of Object.keys(policy)) {
      expect(policy[key], `${key} reached the store as undefined`).not.toBeUndefined();
    }
    // The store-level tri-state has the same rule.
    expect(Object.keys(evalStoreOptions(BASE)).sort()).toEqual(["graph"]);
  });

  it("keeps the waiver list honest — every waiver names a live field and gives a real reason", () => {
    const fields = new Set(policyFields());
    for (const entry of NOT_SETTABLE) {
      expect(fields, `waiver for a field that no longer exists: ${entry.field}`).toContain(entry.field);
      expect(entry.reason.length, `waiver for ${entry.field} needs a real reason`).toBeGreaterThan(80);
      expect(
        /not wired|todo|later|not yet/i.test(entry.reason),
        `"${entry.reason}" restates the defect instead of justifying it`
      ).toBe(false);
    }
  });

  it("reaches the store-level ranking options too, including the weight a published column had to patch", () => {
    const store = evalStoreOptions({ ...BASE, ...armFlags(["--embedding-weight", "120", "--lexical", "on"]) }) as Record<
      string,
      unknown
    >;
    expect(store.embeddingWeight).toBe(120);
    expect(store.lexical).toBe(true);
    // `--embedder off` must reach the store as an explicit `null`, not as an absent key: absent is the
    // process default, and on a credentialled process that is a live model.
    expect(evalStoreOptions({ ...BASE, ...armFlags(["--embedder", "off"]) })).toHaveProperty("embedder", null);
  });

  it("labels the arm it ran, and distinguishes `off` from `default(off)`", () => {
    const omitted = systemUnderTest(BASE);
    expect(omitted).toContain(`join=default(${DEFAULT_MEMORY_JOIN_COMPLETION ? "on" : "off"})`);
    expect(omitted).toContain(`rankResolution=default(${DEFAULT_MEMORY_RANK_RESOLUTION ? "on" : "off"})`);
    expect(omitted).toContain(`embeddingWeight=default(${DEFAULT_EMBEDDING_WEIGHT})`);

    const explicit = systemUnderTest({ ...BASE, ...armFlags(["--join", "off", "--embedding-weight", "6"]) });
    expect(explicit).toContain("join=off");
    expect(explicit).not.toContain("join=default");
    expect(explicit).toContain("embeddingWeight=6");
    // A report that cannot tell an explicit setting from a default cannot be re-run by anyone else,
    // and the two stop being the same store the moment a constant moves.
    expect(explicit).not.toEqual(omitted);

    // `legInterleave` is labelled only when set, so the labels (and the shard fingerprints built on them)
    // of every run that predates the flag stay the same; `on` and `off` are still told apart from omitted.
    expect(omitted).not.toContain("legInterleave");
    expect(systemUnderTest({ ...BASE, ...armFlags(["--leg-interleave", "on"]) })).toContain(" legInterleave=on");
    expect(systemUnderTest({ ...BASE, ...armFlags(["--leg-interleave", "off"]) })).toContain(" legInterleave=off");
  });

  it("makes the shard fingerprint arm-sensitive: a join-ON checkpoint cannot be resumed join-OFF", async () => {
    const { shardFingerprint } = await import("./memory-eval-resume.js");
    const meta = { benchmarkId: "locomo", split: "locomo10", sessionRollup: false } as const;
    const on = shardFingerprint({ ...BASE, ...armFlags(["--join", "on"]) }, meta, 1, 0, []);
    const off = shardFingerprint({ ...BASE, ...armFlags(["--join", "off"]) }, meta, 1, 0, []);
    const omitted = shardFingerprint(BASE, meta, 1, 0, []);
    expect(on).not.toBe(off);
    expect(omitted).not.toBe(off);
  });

  it("refuses a bare or malformed arm flag instead of re-reading it as `on`", () => {
    expect(() => armFlags(["--join"])).toThrow(/requires a value/);
    expect(() => armFlags(["--join", "--dataset-root"])).toThrow(/requires a value/);
    expect(() => armFlags(["--join", "true"])).toThrow(/requires a value/);
    expect(() => armFlags(["--embedding-weight"])).toThrow(/requires a NUMBER/);
    expect(() => armFlags(["--embedding-weight", "sixty"])).toThrow(/requires a NUMBER/);
    expect(() => armFlags(["--rank-fusion", "yes"])).toThrow(/requires one of/);
    expect(() => armFlags(["--leg-interleave"])).toThrow(/requires a value/);
    expect(() => armFlags(["--rank-fusion-ties", "insertion"])).toThrow(/Unknown --rank-fusion-ties/);
    expect(() => armFlags(["--strategy", "relatinal"])).toThrow(/Unknown --strategy/);
    expect(() => armFlags(["--retrieval-weight", "keywordWieght=2"])).toThrow(/Unknown --retrieval-weight field/);
    expect(() => armFlags(["--retrieval-weight", "kindBoosts.eposodic=2"])).toThrow(/Unknown memory kind/);
    expect(() => armFlags(["--retrieval-weight", "keywordWeight"])).toThrow(/expects <field>=<value>/);
  });

  it("takes every occurrence of the repeatable weight flag, not only the first", () => {
    const policy = policyFor([
      "--retrieval-weight",
      "keywordWeight=2",
      "--retrieval-weight",
      "recencyWeight=3",
      "--retrieval-weight",
      "kindBoosts.preference=4"
    ]);
    expect(policy.keywordWeight).toBe(2);
    expect(policy.recencyWeight).toBe(3);
    expect(policy.kindBoosts).toEqual({ preference: 4 });
  });
});
