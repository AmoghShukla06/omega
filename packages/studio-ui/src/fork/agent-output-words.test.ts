// Which outputs read as an agent step's: its answer, a list of tool results, and what it learned and wrote to
// memory, each a count or a list. The record's ids are not asked for: Edit output and fork leaves them out first.
import { describe, expect, it } from "vitest";
import { AGENT_OUTPUT_LABELS, isAgentStepOutput } from "./agent-output-words.js";

const output = { content: "Order 42 ships tomorrow.", toolResults: [], learningItems: 0, memoriesWritten: 0 };

describe("isAgentStepOutput", () => {
  it("reads an agent step's output with counts", () => expect(isAgentStepOutput(output)).toBe(true));
  it("reads an agent step's output with lists for what it learned and wrote", () =>
    expect(isAgentStepOutput({ ...output, learningItems: [{ text: "a" }], memoriesWritten: [] })).toBe(true));
  it("reads it beside the record's own keys", () => expect(isAgentStepOutput({ agentId: "support", id: "rec_1", ...output })).toBe(true));
  it("does not read an output without content", () => {
    const { content: _content, ...rest } = output;
    expect(isAgentStepOutput(rest)).toBe(false);
  });
  it("does not read an output whose tool results are not a list", () => expect(isAgentStepOutput({ ...output, toolResults: {} })).toBe(false));
  it("does not read an output whose counts are text", () => expect(isAgentStepOutput({ ...output, learningItems: "0" })).toBe(false));
  it("does not read a list", () => expect(isAgentStepOutput([output])).toBe(false));
  it("does not read null", () => expect(isAgentStepOutput(null)).toBe(false));
  it("does not read keys an object only inherits", () => expect(isAgentStepOutput(Object.create(output))).toBe(false));
});

describe("AGENT_OUTPUT_LABELS", () => {
  it("names the four keys in words", () => expect(AGENT_OUTPUT_LABELS).toEqual({
    content: "Answer", toolResults: "Tool results", learningItems: "Things it learned", memoriesWritten: "Memories it wrote"
  }));
});
