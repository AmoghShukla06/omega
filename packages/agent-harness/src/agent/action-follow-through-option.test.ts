// Deterministic scripted-provider evidence: `createHarnessAgent({ actionFollowThrough })` reaches core's run option.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, type ModelProvider, type ModelRequest, type ModelResponse, type OmegaRuntimeRunOptions } from "@omega/core";
import { createHarnessAgent, type CreateHarnessAgentOptions } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** The run options of every runtime run the task starts. */
async function runOptions(extra: Pick<CreateHarnessAgentOptions, "actionFollowThrough">) {
  const parent = resolve(process.cwd(), ".omega/action-follow-through");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "fixture-"));
  roots.push(root);
  const seen: (OmegaRuntimeRunOptions | undefined)[] = [];
  const original = OmegaRuntime.prototype.run;
  vi.spyOn(OmegaRuntime.prototype, "run").mockImplementation(function (this: OmegaRuntime, ...args: Parameters<OmegaRuntime["run"]>) {
    seen.push(args[2]);
    return original.apply(this, args);
  });
  const provider: ModelProvider = {
    id: "aft-script", supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> { return { content: "Done." }; }
  };
  const result = await createHarnessAgent({ profile: { ...leanProfile(), webSearch: false }, provider, ...extra, sandboxKind: "local" })
    .runTask({ taskId: "aft", goal: "Say done.", workdir: root, maxTurns: 4, allowedTools: ["file_read"] });
  expect(result.status).toBe("completed");
  expect(seen.length).toBeGreaterThan(0);
  return seen;
}

describe("createHarnessAgent actionFollowThrough", () => {
  it("rejects bad actionFollowThrough policies before starting a task", () => {
    expect(() => createHarnessAgent({ provider: { id: "stub", supports: ["text"], async generate() { return { content: "Noted." }; } }, actionFollowThrough: { maxContinuations: -1 }, sandboxKind: "local" })).toThrow(RangeError);
    expect(() => createHarnessAgent({ actionFollowThrough: true as never, sandboxKind: "local" })).toThrow(TypeError);
  });

  it("a task check repair is not a user reply to a file_write proposal", async () => {
    const parent = resolve(process.cwd(), ".omega/action-follow-through");
    mkdirSync(parent, { recursive: true });
    const root = mkdtempSync(join(parent, "repair-"));
    roots.push(root);
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = { id: "repair-script", supports: ["text"], async generate(request) {
      requests.push({ ...request, messages: [...request.messages] });
      return { content: requests.length === 1 ? "Shall I run file_write on the note?" : "Noted." };
    } };
    let checks = 0;
    const result = await createHarnessAgent({ provider, profile: { ...leanProfile(), webSearch: false }, sandboxKind: "local" }).runTask({
      taskId: "repair", goal: "Check the note.", workdir: root, maxTurns: 6, allowedTools: ["file_write"],
      completionCheck: async () => ({ passed: ++checks === 2 })
    });
    expect(result.status).toBe("completed");
    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages.at(-1)).toMatchObject({ content: expect.stringContaining("[TASK-CHECK]"), metadata: { runtimeContinuation: "task_check" } });
  });

  it("P2_2C_HARNESS_FALSE_IS_FORWARDED", async () => {
    for (const options of await runOptions({ actionFollowThrough: false })) expect(options?.actionFollowThrough).toBe(false);
  });

  it("P2_2C_HARNESS_OBJECT_IS_FORWARDED", async () => {
    for (const options of await runOptions({ actionFollowThrough: { maxContinuations: 1 } })) {
      expect(options?.actionFollowThrough).toEqual({ maxContinuations: 1 });
    }
  });

  it("P2_2C_HARNESS_DEFAULT_LEAVES_CORE_DEFAULT_ON", async () => {
    // Absent, so core applies its default `{ maxContinuations: 1 }` (on).
    for (const options of await runOptions({})) expect(options === undefined || !Object.hasOwn(options, "actionFollowThrough")).toBe(true);
  });
});
