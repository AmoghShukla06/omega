import { describe, expect, it } from "vitest";
import { normalizeEntityName } from "./extract.js";
import { resolutionTokens } from "./resolve.js";

describe("the name of a graph entity", () => {
  it("loses the punctuation around it and keeps the characters inside it", () => {
    expect(
      [
        "(Vega Cluster),",
        "src/app/config.ts.",
        "packages/core:",
        "...",
        "\u00abA\u00bb",
        " a  b!. ",
      ].map(normalizeEntityName),
    ).toEqual(["vega cluster", "src/app/config.ts", "packages/core", "", "a", "a b!"]);
    expect(resolutionTokens("The (Vega) cluster, at packages/core. !! \u00e9t\u00e9")).toEqual([
      "the",
      "vega",
      "cluster",
      "at",
      "packages/core.",
      "t",
    ]);
  });

  it("is read in step with its length", () => {
    const long = `a${"!".repeat(200_000)}b`;
    const dots = `a${".".repeat(200_000)}b`;
    costsLessThanReading(long, 500, () =>
      expect(resolutionTokens(long)[0]).toHaveLength(long.length),
    );
    costsLessThanReading(long, 500, () =>
      expect(normalizeEntityName(long)).toHaveLength(long.length),
    );
    costsLessThanReading(dots, 500, () =>
      expect(normalizeEntityName(dots)).toHaveLength(dots.length),
    );
  });
});

/** Runs `work` and expects it to take less time than reading `text` one character at a time, `passes` times over. */
function costsLessThanReading(text: string, passes: number, work: () => unknown): void {
  let seen = 0;
  const readFrom = performance.now();
  for (let pass = 0; pass < passes; pass += 1)
    for (let at = 0; at < text.length; at += 1) seen += text.charCodeAt(at);
  const reading = performance.now() - readFrom;
  expect(seen).toBeGreaterThan(0);
  const workFrom = performance.now();
  work();
  expect(performance.now() - workFrom).toBeLessThan(reading);
}
