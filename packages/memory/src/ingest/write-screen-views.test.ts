import { describe, expect, it } from "vitest";
import { normalizedSecretViews, viewBound } from "./write-screen.js";

/** (b): the normalized views stay inside their bound for ordinary text, and report past it. */
describe("normalizedSecretViews bound", () => {
  it("the views of ordinary text stay inside the bound", () => {
    const text = ["The deploy job runs nightly.", "name,age\nAna,34\nBea,29", "Commit 3f2a9c1e4b7d8a6f0e5c2b1a9d8e7f6a5b4c3d2e shipped."].join("\n").repeat(500);
    const views = normalizedSecretViews(text);
    expect(views).toBeDefined();
    expect(views!.length).toBeLessThanOrEqual(viewBound(text.length));
  });
  it("text whose views pass the bound reports undefined (the caller refuses)", () => {
    const dense = Array.from({ length: 4000 }, (_, i) => `sk- A1b2 ${i % 10}x9 Q7r8 Z${i % 7}k3 W4v5 M6n7 P8q9 R1s2 T3u4 V5w6 X7y8`).join("\n");
    expect(normalizedSecretViews(dense)).toBeUndefined();
  });
  it("a clean ASCII text has no extra view", () => {
    expect(normalizedSecretViews("The deploy job runs nightly and posts a summary.")).toBe("");
  });
});
