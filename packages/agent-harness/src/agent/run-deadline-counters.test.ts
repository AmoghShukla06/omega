import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defineTool, type ModelProvider, type ModelRequest } from "@omega/core";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

const FINISH_NOW = "Finish now: give your final answer or run your last command.";
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "harness-deadline-counters-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/**
 * One scripted model: three tool steps, then the answer. Each tool step moves the injected clock to the next fraction in
 * `fractions` of a 100 s deadline. Returns every request in order and the task result.
 */
async function scripted(fractions: readonly number[], extra: Partial<AgentTaskInput>): Promise<{ requests: ModelRequest[]; result: AgentTaskResult }> {
  let clock = 0;
  let step = 0;
  const requests: ModelRequest[] = [];
  const work = defineTool({
    name: "work_step", description: "Do one step.", inputSchema: { type: "object" },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: async () => { clock = (fractions[step++] ?? fractions.at(-1) ?? 0) * 100_000; return "done"; }
  });
  const provider: ModelProvider = {
    id: "counter-harness", supports: ["text"],
    async generate(request) {
      requests.push(structuredClone({ ...request, signal: undefined }));
      return requests.length <= fractions.length
        ? { content: "Working.", toolCalls: [{ id: `s${requests.length}`, name: "work_step", arguments: {} }] }
        : { content: "Finished." };
    }
  };
  const handle = createHarnessAgent({
    profile: leanProfile({ webSearch: false, toolConcurrency: 1 }), provider, instructions: "Work.", extraTools: [work], workdirRoot: root,
    sandboxKind: "local"
  });
  const deadline = extra.deadline === undefined ? undefined : { ...extra.deadline, now: () => clock };
  const result = await handle.runTask({ taskId: "dc", goal: "Do the work.", workdir: root, allowedTools: ["work_step"], ...extra, ...(deadline ? { deadline } : {}) });
  return { requests, result };
}
// The memory timestamps in message metadata are wall-clock times and differ between two runs.
const stable = (request: unknown): string => JSON.stringify(request).replace(/"omegaMemory\w+AtMs":\d+/g, "");
const withoutNudge = (request: ModelRequest) => stable({
  ...request, messages: request.messages.filter((m) => !(m.role === "system" && m.content === FINISH_NOW))
});

describe("harness result carries the deadline counters", () => {
  it("with a deadline set the result holds the nudge count as an integer", async () => {
    const { result } = await scripted([0.2, 0.4, 0.6], { deadline: { inMs: 100_000 } });
    expect(result.deadlineNudgeFired).toBe(0);
  });

  it("a nudge counts 1", async () => {
    const { result } = await scripted([0.5, 0.95, 0.95], { deadline: { inMs: 100_000 } });
    expect(result.deadlineNudgeFired).toBe(1);
  });

  it("without a deadline the result has no counter keys", async () => {
    const { result } = await scripted([0.2, 0.4, 0.6], {});
    expect(Object.hasOwn(result, "deadlineNudgeFired")).toBe(false);
  });
});

describe("fixture request-body diff: deadline versus no deadline", () => {
  it("(i) a clock that crosses 90% mid-run: one request differs, by the one nudge, and deadlineNudgeFired is 1", async () => {
    const withDeadline = await scripted([0.5, 0.95, 0.95], { deadline: { inMs: 100_000 } });
    const plain = await scripted([0.5, 0.95, 0.95], {});
    expect(withDeadline.requests).toHaveLength(plain.requests.length);
    const differing = withDeadline.requests.filter((request, i) => stable(request) !== stable(plain.requests[i]!));
    expect(differing).toHaveLength(1);
    expect(differing.every((request) => request.messages.filter((m) => m.role === "system" && m.content === FINISH_NOW).length === 1)).toBe(true);
    withDeadline.requests.forEach((request, i) => expect(withoutNudge(request)).toBe(withoutNudge(plain.requests[i]!)));
    expect(differing).toHaveLength(withDeadline.result.deadlineNudgeFired!);
    expect(withDeadline.result.deadlineNudgeFired).toBe(1);
  });

  it("(ii) a run that ends before 90%: no request differs and deadlineNudgeFired is 0", async () => {
    const withDeadline = await scripted([0.2, 0.4, 0.5], { deadline: { inMs: 100_000 } });
    const plain = await scripted([0.2, 0.4, 0.5], {});
    expect(withDeadline.requests).toHaveLength(plain.requests.length);
    expect(withDeadline.requests.filter((request, i) => stable(request) !== stable(plain.requests[i]!))).toHaveLength(0);
    expect(withDeadline.result.deadlineNudgeFired).toBe(0);
  });
});
