// The "Run started → result" line's words: plain words from a markdown answer, one bounded line, the failure
// TurnView hands it (not a raw step error), and "Run queued" for a run that waits its turn to start.
import { describe, expect, it } from "vitest";
import { answerShape } from "../render/answer-shape.js";
import { firstLine, runStartedWords } from "./run-started.js";

const title = (id: string) => (id === "warehouse" ? "Warehouse check" : id);

describe("runStartedWords", () => {
  it("reads a markdown answer's first line as plain words, past a fence opener", () => {
    expect(firstLine("```json\n{\"a\": 1}\n```")).toBe("{\"a\": 1}");
    expect(firstLine("> # **Order A-1042 has shipped.**\nMore")).toBe("Order A-1042 has shipped.");
    expect(firstLine("See [the order](https://example.test/a) for details")).toBe("See the order for details");
  });

  it("keeps the line bounded and holds the full words for its title", () => {
    const long = "word ".repeat(100).trim();
    const { words, full } = runStartedWords("succeeded", { steps: [] }, answerShape(long), undefined, title);
    expect(words.length).toBeLessThan(200);
    expect(words.endsWith("…")).toBe(true);
    expect(full).toBe(`Run started → Done: ${long}`);
  });

  it("says the failure it is given, and only the status when it is given none", () => {
    const steps = [{ nodeId: "draft", kind: "agent", status: "failed", error: "Workflow run was aborted: the worker (pid 4242) exited" }] as never;
    expect(runStartedWords("failed", { steps }, undefined, undefined, title).words).toBe("Run started → Failed");
    expect(runStartedWords("failed", { steps }, undefined, "The model refused the request.", title).words).toBe("Run started → Failed: The model refused the request.");
  });

  it("says Run queued while the run waits its turn to start", () => {
    expect(runStartedWords("queued", { steps: [] }, undefined, undefined, title).words).toMatch(/^Run queued → /);
  });
});
