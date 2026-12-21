import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defineTool, type ModelProvider, type ModelRequest } from "@omega/core";
import type { AgentTaskInput } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

const FINISH_NOW = "Finish now: give your final answer or run your last command.";
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "harness-run-deadline-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** One tool step that moves the injected clock to 90% of the deadline (100 s left of 1000 s), then the answer. */
async function run(extra: Partial<AgentTaskInput>): Promise<ModelRequest[]> {
  let clock = 0;
  const seen: ModelRequest[] = [];
  const work = defineTool({
    name: "work_step", description: "Do one step.", inputSchema: { type: "object" },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: async () => { clock = 900_000; return "done"; }
  });
  const provider: ModelProvider = {
    id: "deadline-harness", supports: ["text"],
    async generate(request) {
      seen.push(request);
      return seen.length === 1 ? { content: "Working.", toolCalls: [{ id: "s1", name: "work_step", arguments: {} }] } : { content: "Finished." };
    }
  };
  const handle = createHarnessAgent({
    profile: leanProfile({ webSearch: false, toolConcurrency: 1 }), provider, instructions: "Work.", extraTools: [work], workdirRoot: root,
    sandboxKind: "local"
  });
  const deadline = extra.deadline === undefined ? undefined : { ...extra.deadline, now: () => clock };
  await handle.runTask({ taskId: "rd", goal: "Do the work.", workdir: root, allowedTools: ["work_step"], ...extra, ...(deadline ? { deadline } : {}) });
  return seen;
}
const nudges = (request: ModelRequest): number => request.messages.filter((m) => m.role === "system" && m.content === FINISH_NOW).length;

describe("task deadline reaches core's run options", () => {
  it("nudges once near the deadline and leaves effort and the call signal alone by default", async () => {
    const seen = await run({ deadline: { inMs: 1_000_000 } });
    expect(seen.map((r) => r.reasoningEffort)).toEqual([undefined, undefined]);
    expect(seen.map(nudges)).toEqual([0, 1]);
    expect(seen.every((r) => r.signal === undefined)).toBe(true);
  });
  it("passes the finish-message toggle off", async () => {
    const noNudge = await run({ deadline: { inMs: 1_000_000 }, deadlineFinishNudge: false });
    expect(noNudge.map(nudges)).toEqual([0, 0]);
  });
  it("changes nothing without a deadline", async () => {
    const seen = await run({});
    expect(seen.map((r) => r.reasoningEffort)).toEqual([undefined, undefined]);
    expect(seen.map(nudges)).toEqual([0, 0]);
  });
});
