// SocietyConfig.maxSubtaskRuns wiring and cap checks:
//   - raises core's termination.maxSubtaskRuns and the harness's parts and seats caps up to 99;
//   - rejects values outside the whole numbers 1..99 with a RangeError before calling a model or runSociety;
//   - unset, leaves core's termination without a maxSubtaskRuns key and keeps the default cap of 20;
//   - "verified" mode ignores the field.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest } from "@omega/core";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import type { SocietyConfig } from "./profiles.js";

const { runSocietyMock } = vi.hoisted(() => ({
  runSocietyMock: vi.fn(async (..._args: Parameters<typeof import("@omega/core").runSociety>) => ({
    mergedArtifact: "done",
    trace: { events: [] },
    status: "completed"
  }))
}));

vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return { ...actual, runSociety: runSocietyMock };
});

// Imported after the mock so society.ts and create-harness-agent.ts reach the mocked runSociety.
const {
  HARNESS_SOCIETY_MAX_SEATS,
  HARNESS_SOCIETY_MAX_WALL_CLOCK_MS,
  HARNESS_SOCIETY_PER_SUBTASK_MS,
  runSocietyTask,
  societySeatId,
  societySeatRoster
} = await import("./society.js");
const { createHarnessAgent } = await import("./create-harness-agent.js");
const { leanProfile } = await import("./profiles.js");

const runner: (task: AgentTaskInput) => Promise<AgentTaskResult> = async (task) => ({
  taskId: task.taskId,
  status: "completed",
  output: "member output",
  turns: 1,
  toolCalls: 0,
  toolsUsed: [],
  toolFailures: 0,
  artifacts: [],
  startedAtMs: 0,
  endedAtMs: 1
});

function makeProvider() {
  const generate = vi.fn(async (_request: ModelRequest) => ({ content: "done" }));
  const provider: ModelProvider = {
    id: "test-provider",
    supports: ["text"] as const,
    generate
  };
  return { provider, generate };
}

const task: AgentTaskInput = { taskId: "max-subtask-runs", goal: "Write all sections of the report" };
const planRequest: ModelRequest = {
  agent: { id: "society", name: "Society", instructions: "", model: "test-provider" },
  messages: [{ role: "user", content: task.goal }],
  tools: [],
  modalities: ["text"]
};

const partsOf = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ goal: `Write section ${index + 1} of the report` }));
const partIds = (count: number) =>
  Array.from({ length: count }, (_, index) => `part-${index + 1}`);

const scratchDirs: string[] = [];
afterEach(() => {
  runSocietyMock.mockClear();
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("SocietyConfig.maxSubtaskRuns", () => {
  it("21 parts with maxSubtaskRuns: 25 passes termination.maxSubtaskRuns 25 to core and builds 21 subtasks (part-1 to part-21)", async () => {
    const { provider } = makeProvider();
    const result = await runSocietyTask(task, {
      runner,
      provider,
      config: { maxSubtaskRuns: 25, parts: partsOf(21) }
    });

    expect(result.status).toBe("completed");
    expect(runSocietyMock).toHaveBeenCalledTimes(1);
    const options = runSocietyMock.mock.calls[0]?.[3];
    expect(options?.termination?.maxSubtaskRuns).toBe(25);
    expect(options?.decompositionAuthority).toBe("fixed");

    const planReply = await options?.decompositionProvider?.generate(planRequest);
    const content = typeof planReply?.content === "string" ? planReply.content : "";
    const parsed = JSON.parse(content) as { readonly subtasks: readonly { readonly id: string }[] };
    expect(parsed.subtasks).toHaveLength(21);
    expect(parsed.subtasks.map((subtask) => subtask.id)).toStrictEqual(partIds(21));
  });

  it("seats: 21 with maxSubtaskRuns: 25 produces a 21-member roster ending at harness:member-21, and societySeatRoster(21, 25) matches", async () => {
    const { provider } = makeProvider();
    const result = await runSocietyTask(task, {
      runner,
      provider,
      config: { seats: 21, maxSubtaskRuns: 25 }
    });

    expect(result.status).toBe("completed");
    expect(runSocietyMock).toHaveBeenCalledTimes(1);
    const candidates = runSocietyMock.mock.calls[0]?.[1];
    const options = runSocietyMock.mock.calls[0]?.[3];

    expect(candidates).toHaveLength(21);
    expect(candidates?.[0]?.id).toBe("harness:member-01");
    expect(candidates?.[20]?.id).toBe("harness:member-21");
    expect(options?.termination?.maxSubtaskRuns).toBe(25);
    expect(options?.roles).toHaveLength(21);
    expect(options?.roles?.[20]?.name).toBe("seat-21");

    const direct = societySeatRoster(21, 25);
    expect(direct).toHaveLength(21);
    expect(direct[0]?.id).toBe("harness:member-01");
    expect(direct[20]?.id).toBe("harness:member-21");
  });

  it("seats above maxSubtaskRuns or non-numeric seats with maxSubtaskRuns: 25 fail naming 25 before any model call", async () => {
    const { provider, generate } = makeProvider();
    const over = await runSocietyTask(task, {
      runner,
      provider,
      config: { seats: 26, maxSubtaskRuns: 25 }
    }).then(() => undefined, (thrown: unknown) => thrown);
    expect(over).toBeInstanceOf(RangeError);
    expect((over as Error).message).toBe("seats must be a whole number from 1 to 25, got 26.");

    const nonNumber = await runSocietyTask(task, {
      runner,
      provider,
      config: { seats: "21" as unknown as number, maxSubtaskRuns: 25 }
    }).then(() => undefined, (thrown: unknown) => thrown);
    expect(nonNumber).toBeInstanceOf(RangeError);
    expect((nonNumber as Error).message).toBe("seats must be a whole number from 1 to 25, got string.");

    expect(generate).not.toHaveBeenCalled();
    expect(runSocietyMock).not.toHaveBeenCalled();
  });

  it.each([
    [0, "0"],
    [1.5, "1.5"],
    [100, "100"],
    ["25", "string"],
    [null, "null"]
  ] as const)("maxSubtaskRuns %j fails with a RangeError before calling a model or runSociety", async (badValue, described) => {
    const { provider, generate } = makeProvider();
    const error = await runSocietyTask(task, {
      runner,
      provider,
      config: { maxSubtaskRuns: badValue } as unknown as SocietyConfig
    }).then(() => undefined, (thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toBe(`maxSubtaskRuns must be a whole number from 1 to 99, got ${described}.`);
    expect(generate).not.toHaveBeenCalled();
    expect(runSocietyMock).not.toHaveBeenCalled();
  });

  it("26 parts with maxSubtaskRuns: 25 fails with a RangeError naming 25 before any model call", async () => {
    const { provider, generate } = makeProvider();
    const error = await runSocietyTask(task, {
      runner,
      provider,
      config: { maxSubtaskRuns: 25, parts: partsOf(26) }
    }).then(() => undefined, (thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toBe("parts lists 26 parts, more than maxSubtaskRuns (25).");
    expect(generate).not.toHaveBeenCalled();
    expect(runSocietyMock).not.toHaveBeenCalled();
  });

  describe("guards when maxSubtaskRuns is unset or ignored", () => {
    it("21 parts with maxSubtaskRuns unset fail with the default message naming 20", async () => {
      const { provider, generate } = makeProvider();
      const error = await runSocietyTask(task, {
        runner,
        provider,
        config: { parts: partsOf(21) }
      }).then(() => undefined, (thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(RangeError);
      expect((error as Error).message).toBe("parts lists 21 parts, more than maxSubtaskRuns (20).");
      expect(generate).not.toHaveBeenCalled();
      expect(runSocietyMock).not.toHaveBeenCalled();
    });

    it("seats: 21 with maxSubtaskRuns unset fails with the default message naming 20", async () => {
      const { provider, generate } = makeProvider();
      const error = await runSocietyTask(task, {
        runner,
        provider,
        config: { seats: 21 }
      }).then(() => undefined, (thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(RangeError);
      expect((error as Error).message).toBe("seats must be a whole number from 1 to 20, got 21.");
      expect(generate).not.toHaveBeenCalled();
      expect(runSocietyMock).not.toHaveBeenCalled();
    });

    it("core termination omits maxSubtaskRuns when config.maxSubtaskRuns is unset", async () => {
      const { provider } = makeProvider();
      await runSocietyTask(task, { runner, provider, config: {} });

      expect(runSocietyMock).toHaveBeenCalledTimes(1);
      const termination = runSocietyMock.mock.calls[0]?.[3]?.termination;
      expect(termination).toStrictEqual({
        maxWallClockMs: HARNESS_SOCIETY_MAX_WALL_CLOCK_MS,
        perSubtaskMs: HARNESS_SOCIETY_PER_SUBTASK_MS
      });
      expect(Object.hasOwn(termination ?? {}, "maxSubtaskRuns")).toBe(false);
    });

    it("ignores maxSubtaskRuns inherited from the prototype (own-property check)", async () => {
      const { provider } = makeProvider();
      const inherited = Object.create({ maxSubtaskRuns: 25 }) as SocietyConfig;
      await runSocietyTask(task, { runner, provider, config: inherited });
      expect(Object.hasOwn(runSocietyMock.mock.calls[0]?.[3]?.termination ?? {}, "maxSubtaskRuns")).toBe(false);

      runSocietyMock.mockClear();
      const inheritedWithParts = Object.assign(
        Object.create({ maxSubtaskRuns: 25 }) as SocietyConfig,
        { parts: partsOf(21) }
      );
      const error = await runSocietyTask(task, { runner, provider, config: inheritedWithParts })
        .then(() => undefined, (thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(RangeError);
      expect((error as Error).message).toBe("parts lists 21 parts, more than maxSubtaskRuns (20).");
      expect(runSocietyMock).not.toHaveBeenCalled();
    });

    it("default seat helpers keep HARNESS_SOCIETY_MAX_SEATS at 20 and array-map societySeatId", () => {
      expect(HARNESS_SOCIETY_MAX_SEATS).toBe(20);
      expect(() => societySeatRoster(21)).toThrow(RangeError);
      expect(() => societySeatId(21)).toThrow(RangeError);
      expect([1, 2, 9, 10, 20].map(societySeatId)).toStrictEqual([
        "harness:member-01",
        "harness:member-02",
        "harness:member-09",
        "harness:member-10",
        "harness:member-20"
      ]);
    });

    it("verified mode ignores maxSubtaskRuns", async () => {
      const workdir = mkdtempSync(join(tmpdir(), "harness-max-subtask-runs-"));
      scratchDirs.push(workdir);
      const { provider } = makeProvider();
      const agent = createHarnessAgent({
        profile: leanProfile({
          webSearch: false,
          society: { mode: "verified", verifiedMaxDepth: 0, maxSubtaskRuns: 0 }
        }),
        provider,
        sandboxKind: "local"
      });

      const result = await agent.runTask({
        taskId: "verified-ignores-max-subtask-runs",
        goal: "produce the answer",
        workdir,
        metadata: { verifyCommand: "true" }
      });

      expect(result.status).toBe("completed");
      expect(runSocietyMock).not.toHaveBeenCalled();
    }, 30_000);
  });
});
