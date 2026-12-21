// Compare's words name a saved point's steps as the map labels them (journey-studio); two steps that share a
// label stay two steps in the count of what changed.
import { describe, expect, it } from "vitest";
import { changeLines } from "./change-words.js";

const labels = new Map([["final", "Output"], ["triage", "Agent"], ["review", "Agent"]]);
const stepName = (id: string) => labels.get(id) ?? id;

describe("Compare words with the map's step names", () => {
  it("names a step by its map label, not its id", () => {
    const { lines } = changeLines({ nodes: { final: { text: "a" } } }, { nodes: { final: { text: "b" } } }, "checkpoint", stepName);
    expect(lines.map((line) => line.text)).toEqual(["Step 'Output': text changed from \"a\" to \"b\""]);
  });

  it("counts two steps that share a label as two, as it does without labels", () => {
    const before = { nodes: {} };
    const after = { nodes: { triage: {}, review: {} } };
    expect(changeLines(before, after, "checkpoint").fields).toBe(2);
    expect(changeLines(before, after, "checkpoint", stepName).fields).toBe(2);
  });
});
