// review round: the map's step name joins only a person's answer (decided-sentence.ts withStepLabel is given a
// name only for a Wait or Approval step); another step's output record shows no "label" field it never had.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

describe("review: the step view's answer name", () => {
  it("is given only for a Wait or Approval step", () => {
    const source = readFileSync(new URL("./StepView.tsx", import.meta.url), "utf8");
    expect(source).toMatch(
      /withStepLabel\(record\.output, node === undefined \|\| !DECISION_KINDS\.has\(node\.kind\) \? undefined : nodeName\(node\)\)/,
    );
  });
});
