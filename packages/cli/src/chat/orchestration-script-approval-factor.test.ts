/**
 * the factor the gate gives a script card picks its headline sentence. Only a script the parser read, with no
 * `agent(…)` call and no "agent" text anywhere, gets the "names no helper agents" sentence; every other script keeps
 * the sentence that says it can start read-only helper agents.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { describeApprovalFactor } from "./approval-risk-gloss.js";
import { orchestrationScriptApprovalFactor } from "./orchestration-script-card.js";
import { loadOrchestrationScriptParser } from "./orchestration-script-scan.js";

beforeAll(async () => {
  await loadOrchestrationScriptParser();
});

describe("orchestrationScriptApprovalFactor", () => {
  it("gives a script with no agent call the no-agents factor", () => {
    expect(orchestrationScriptApprovalFactor("const sum = [2, 3, 5].reduce((a, b) => a + b, 0);\nreturn sum;")).toBe("orchestration_script_no_agents");
  });

  it.each([
    ["a named agent", 'return await agent("x", { agent: "scout" });'],
    ["the default agent", 'return await agent("x");'],
    ["a computed agent", 'const id = args.id; return await agent("x", { agent: id });'],
    ["an alias of agent", 'const run = agent; return await run("x");'],
    ["agent passed as a stage", 'return await pipeline(["x"], agent);'],
    ["the word in a comment", "// no agent here\nreturn 1;"],
    ["an alias through a unicode escape", String.raw`const a = \u0061gent; return await a("hi");`],
    ["an alias through a code point escape", String.raw`const a = \u{61}gent; return await a("hi");`]
  ])("keeps the agents factor for %s", (_name, script) => {
    expect(orchestrationScriptApprovalFactor(script)).toBe("orchestration_script");
  });

  it("keeps the agents factor for input that is not a script string", () => {
    expect(orchestrationScriptApprovalFactor(undefined)).toBe("orchestration_script");
    expect(orchestrationScriptApprovalFactor(42)).toBe("orchestration_script");
  });

  it("glosses both factors with the sandbox and the network off", () => {
    expect(describeApprovalFactor("orchestration_script_no_agents")).toBe("a model-written script, run in a sandbox with the network off; it names no helper agents");
    expect(describeApprovalFactor("orchestration_script")).toBe("a model-written script, run in a sandbox with the network off; it can start read-only helper agents");
  });
});
