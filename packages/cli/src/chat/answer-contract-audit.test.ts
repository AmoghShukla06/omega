import { describe, expect, it } from "vitest";
import {
  answerContractAuditGate,
  answerContractAuditInstruction,
  answerContractAuditReceipt,
  answerContractTaskGuidance,
  answerContractTaskShape,
  statisticalDefinitionFromTask,
} from "./answer-contract-audit.js";

describe("answer contract audit gate", () => {
  it("detects a named-source representation with an adjustment qualifier", () => {
    expect(answerContractAuditGate(
      "According to the named chart, what was the first year above the threshold without adjusting for a split?",
      "FINAL ANSWER: baseline candidate",
    )).toEqual({
      required: true,
      sourceRepresentation: true,
      completePeriodPanel: false,
      coherentRatioGranularity: false,
      collectionCardinality: false,
    });
  });

  it("detects strict every-period entity panels", () => {
    expect(answerContractAuditGate(
      "Which entities remained above the threshold for every year in the period?",
      "FINAL ANSWER: Alpha, Beta",
    )).toMatchObject({ required: true, completePeriodPanel: true });
  });

  it("detects percentage ratios with competing group and per-unit granularities", () => {
    expect(answerContractAuditGate(
      "What percentage above the standard is this whole package with three servings?",
      "FINAL ANSWER: baseline candidate",
    )).toMatchObject({ required: true, coherentRatioGranularity: true });
  });

  it("binds population variance to its requested definition instead of accepting sample variance", () => {
    const task = "Calculate the population variance of these observations, not sample variance.";
    expect(statisticalDefinitionFromTask(task)).toBe("population-variance");
    const shape = answerContractTaskShape(task);
    expect(shape).toMatchObject({ required: true, statisticalDefinition: "population-variance" });
    expect(answerContractTaskGuidance(shape)).toContain("population variance uses n");
    expect(answerContractAuditInstruction(shape)).toContain("population variance versus sample variance");
  });

  it("requires the requested grouping basis for a median", () => {
    const shape = answerContractTaskShape("Compute the median separately for each group.");
    expect(shape).toMatchObject({ required: true, statisticalDefinition: "grouped-median" });
    expect(answerContractAuditInstruction(shape)).toContain("per-group median versus pooled median");
  });

  it.each([
    ["How many matching references appear on the pages for each day of August?", 31],
    ["How many matching references appear in the archived source pages for each day of August?", 31],
    ["Count all matching references across the pages for each day of August.", 31],
    ["Count all matching references for each day of August.", 31],
    ["Report the total count for each day of August.", 31],
    ["How many matching references appear across the pages for each day of August?", 31],
    ["Report a total count across each of the 100 pages.", 100],
  ])("keeps explicit aggregate collection grammar scalar: %s", (task, expectedArity) => {
    const shape = answerContractTaskShape(task);
    expect(shape).toMatchObject({
      required: true,
      collectionCardinality: true,
      collectionOutputMode: "aggregate",
      completePeriodPanel: false,
      expectedCollectionArity: expectedArity,
    });
    const guidance = answerContractTaskGuidance(shape);
    const audit = answerContractAuditInstruction(shape);
    expect(guidance).toContain("one scalar total");
    expect(audit).toContain("one aggregate scalar");
    expect(audit).toContain(`${expectedArity} host-derived input members`);
    if (expectedArity > 32) {
      for (const instruction of [guidance, audit]) {
        expect(instruction).toContain("runtime batch bound of 32");
        expect(instruction).toContain("multiple ordered, non-overlapping");
        expect(instruction).toContain("exact host-derived union manifest");
      }
    }
  });

  it.each([
    ["For each day of August, how many matching references appear?", 31],
    ["Report the count for each day of August.", 31],
    ["How many matching references appear for each day of August, respectively?", 31],
    ["How many matching references are there for each day of August?", 31],
    ["What is the count for each day of August?", 31],
    ["Give me how many matching references appear for each day of August.", 31],
    ["Report the count for each of the 31 pages.", 31],
  ])("detects explicit per-member output grammar: %s", (task, expectedArity) => {
    const shape = answerContractTaskShape(task);
    expect(shape).toMatchObject({
      required: true,
      collectionCardinality: true,
      collectionOutputMode: "per-member",
      expectedCollectionArity: expectedArity,
    });
    expect(answerContractTaskGuidance(shape)).toContain(`${expectedArity} terminal values`);
    expect(answerContractAuditInstruction(shape)).toContain("correctly sized vector");
  });

  it.each([
    "How many records are available? Summarize each day in prose.",
    "Count the sources. For each day, describe the headline.",
    "How many records are available; summarize each day in prose.",
    "How many records are available, and for each day describe the headline.",
  ])("requires the count and collection axis in the same clause: %s", (task) => {
    expect(answerContractTaskShape(task)).toMatchObject({
      required: false,
      collectionCardinality: false,
    });
  });

  it("does not let respectively in another clause override an aggregate acquisition modifier", () => {
    const shape = answerContractTaskShape(
      "How many references appear on the pages for each day of August? Return archive A and archive B respectively.",
    );
    expect(shape).toMatchObject({
      collectionCardinality: true,
      collectionOutputMode: "aggregate",
      expectedCollectionArity: 31,
    });
  });

  it("does not let respectively in a coordinated clause resolve an ambiguous collection clause", () => {
    const shape = answerContractTaskShape(
      "How many references concern each day of August, while archive A and archive B are listed respectively.",
    );
    expect(shape).toMatchObject({ collectionCardinality: true, expectedCollectionArity: 31 });
    expect(shape).not.toHaveProperty("collectionOutputMode");
  });

  it.each([
    "How many matching references concern each day of August?",
    "How many days are in each month?",
    "How many matching references concern each day of August? Return archive A and archive B respectively.",
    "How many references appear on the pages for each day of August? Report the count for each month.",
  ])("fails closed when the collection output mode remains ambiguous: %s", (task) => {
    const shape = answerContractTaskShape(task);
    expect(shape).toMatchObject({ required: true, collectionCardinality: true });
    expect(shape).not.toHaveProperty("collectionOutputMode");
    expect(answerContractTaskGuidance(shape)).toContain("Ambiguous collection output");
    expect(answerContractTaskGuidance(shape)).toContain("fail closed with the unresolved form");
    expect(answerContractAuditInstruction(shape)).toContain("return the unresolved form");
  });

  it("uses respectively only when it occurs in the collection clause", () => {
    expect(answerContractTaskShape(
      "How many matching references concern each day of August, respectively?",
    )).toMatchObject({ collectionOutputMode: "per-member" });
  });

  it("derives an inclusive period width without learning any answer", () => {
    const shape = answerContractTaskShape(
      "Which countries stayed above the threshold for every year in the period 2001-2010?",
    );
    expect(shape).toMatchObject({
      required: true,
      completePeriodPanel: true,
      expectedPeriodCount: 10,
    });
    expect(answerContractAuditInstruction(shape)).toContain("exactly 10 host-derived members");
  });

  it("separates a 2001-2010 conjunctive every-year predicate from explicit per-period output", () => {
    const conjunctive = answerContractTaskShape(
      "How many countries stayed above the threshold for every year in the period 2001-2010?",
    );
    expect(conjunctive).toMatchObject({
      required: true,
      completePeriodPanel: true,
      collectionCardinality: false,
      expectedPeriodCount: 10,
    });
    expect(conjunctive).not.toHaveProperty("collectionOutputMode");

    const perPeriod = answerContractTaskShape(
      "For every year in the period 2001-2010, report how many countries were above the threshold.",
    );
    expect(perPeriod).toMatchObject({
      required: true,
      collectionCardinality: true,
      collectionOutputMode: "per-member",
      expectedPeriodCount: 10,
    });
  });

  it("derives inclusive collection arity for an explicit each-year output", () => {
    const eachYear = answerContractTaskShape(
      "How many countries qualified for each year in the period 2001-2010?",
    );
    expect(eachYear).toMatchObject({
      required: true,
      completePeriodPanel: true,
      collectionCardinality: true,
      collectionOutputMode: "per-member",
      expectedCollectionArity: 10,
      expectedPeriodCount: 10,
    });
  });

  it("does not arm without a candidate or for an ordinary percentage question", () => {
    expect(answerContractTaskShape(
      "According to the chart, report the nominal value.",
    )).toMatchObject({ required: true, sourceRepresentation: true });
    expect(answerContractAuditGate(
      "According to the chart, report the nominal value.",
      "",
    ).required).toBe(false);
    expect(answerContractAuditGate(
      "What percentage of respondents selected the option?",
      "FINAL ANSWER: 42",
    ).required).toBe(false);
  });
});

describe("answer contract pre-execution guidance", () => {
  it("turns detected task shapes into operational, non-oracular planning constraints", () => {
    const shape = answerContractTaskShape(
      "According to the source, which entities qualified for every year before a percentage composition comparison with a standard without adjustment?",
    );
    const guidance = answerContractTaskGuidance(shape);
    expect(shape).toEqual({
      required: true,
      sourceRepresentation: true,
      completePeriodPanel: true,
      coherentRatioGranularity: true,
      collectionCardinality: false,
    });
    expect(guidance).toContain("[answer contract before execution]");
    expect(guidance).toContain("rendered browser/UI path");
    expect(guidance).toContain("source-owned embedded/network payload");
    expect(guidance).toContain("means leave the named display unchanged");
    expect(guidance).toContain("structured query parameters");
    expect(guidance).toContain("never encode query separators");
    expect(guidance).toContain("status and content type");
    expect(guidance).toContain("last-updated timestamp");
    expect(guidance).toContain("later revisions or backfills");
    expect(guidance).toContain("requested period count, qualifying count");
    expect(guidance).toContain("absent required receipt are unresolved work");
    expect(guidance).toContain("composition_percent = 100 * numerator / denominator");
    expect(guidance).toContain("signed_gap = composition_percent - standard_percent");
    expect(guidance).toContain("not an oracle");
  });

  it("requires semantic collection receipts in addition to cardinality", () => {
    const guidance = answerContractTaskGuidance(answerContractTaskShape(
      "Count the matching citations for each page in the archive.",
    ));
    expect(guidance).toContain("Per-member collection count");
    expect(guidance).toContain("complete requested acquisition axis");
    expect(guidance).toContain("exact counting predicate");
    expect(guidance).toContain("representative matched and excluded cases");
    expect(guidance).toContain("later successful independent receipt explicitly supersedes it");
    expect(guidance).toContain("cardinality alone never certifies");
  });

  it("emits no guidance for an ordinary answer shape", () => {
    const shape = answerContractTaskShape("Summarize the main themes in this short passage.");
    expect(shape.required).toBe(false);
    expect(answerContractTaskGuidance(shape)).toBe("");
  });
});

describe("answer contract audit copy", () => {
  it("keeps the audit non-oracular and preserves the requested output contract", () => {
    const gate = answerContractAuditGate(
      "According to the source, which entities qualified for every year before an adjusted percentage ratio comparison?",
      "FINAL ANSWER: Alpha",
    );
    const instruction = answerContractAuditInstruction(gate);
    expect(instruction).toContain("not an oracle");
    expect(instruction).toContain("displayed representation");
    expect(instruction).toContain("not to apply an extra manual transformation");
    expect(instruction).toContain("parameter round trip");
    expect(instruction).toContain("source release/last-updated/vintage");
    expect(instruction).toContain("revisions/backfills");
    expect(instruction).toContain("failed computation");
    expect(instruction).toContain("same record and granularity");
    expect(instruction).toContain("Return one complete replacement answer only");
    expect(answerContractAuditReceipt()).toContain("Answer-contract audit");
  });
});
