import { describe, expect, it } from "vitest";
import { dedupeSocietyLearningHits } from "./society-learning-dedup.js";

describe("society memory learning flag deduplication", () => {
  it("prevents repeated specialization flags from pushing a stored artifact out of top-3 recall", () => {
    const flag = "society specialization flag agent:researcher: focus on research";
    const rankedHits = [
      {
        id: "flag-3",
        content: flag,
        sourceScope: "society",
        metadata: { type: "society-evolution-specialization", waveIndex: 3 },
      },
      {
        id: "flag-2",
        content: flag,
        sourceScope: "society",
        metadata: { type: "society-evolution-specialization", waveIndex: 2 },
      },
      {
        id: "flag-1",
        content: flag,
        sourceScope: "society",
        metadata: { type: "society-evolution-specialization", waveIndex: 1 },
      },
      {
        id: "artifact-monday",
        content: "Monday research artifact: Q4 launch checklist and milestones",
        sourceScope: "shared",
        metadata: { type: "subtask-artifact" },
      },
      {
        id: "artifact-tuesday",
        content: "Tuesday synthesis artifact: architecture notes",
        sourceScope: "shared",
        metadata: { type: "subtask-artifact" },
      },
    ];

    const top3 = dedupeSocietyLearningHits(rankedHits, 3);
    expect(top3).toHaveLength(3);
    expect(top3.map((hit) => hit.id)).toEqual(["flag-3", "artifact-monday", "artifact-tuesday"]);
  });

  it("keeps distinct learning flags while collapsing identical tool-need flags", () => {
    const toolFlag = "society tool need search: missing search tool";
    const specFlag = "society specialization flag agent:writer: focus on write";
    const rankedHits = [
      { id: "t-2", content: toolFlag, sourceScope: "society" },
      { id: "t-1", content: toolFlag, sourceScope: "society" },
      { id: "s-1", content: specFlag, sourceScope: "society" },
      { id: "art-1", content: "Stored report artifact", sourceScope: "shared" },
    ];

    const top3 = dedupeSocietyLearningHits(rankedHits, 3);
    expect(top3.map((hit) => hit.id)).toEqual(["t-2", "s-1", "art-1"]);
  });

  it("does not deduplicate non-flag shared artifacts with identical text", () => {
    const rankedHits = [
      { id: "a-1", content: "duplicate user note", sourceScope: "shared" },
      { id: "a-2", content: "duplicate user note", sourceScope: "shared" },
      { id: "a-3", content: "third artifact", sourceScope: "shared" },
    ];

    const top3 = dedupeSocietyLearningHits(rankedHits, 3);
    expect(top3.map((hit) => hit.id)).toEqual(["a-1", "a-2", "a-3"]);
  });
});
