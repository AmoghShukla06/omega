// the society dispatch path does no fsync on the event loop for the run's own queue file, keeps the
// documented fsync for a caller's `queueFilePath`, and `durableDispatch.inMemory` runs the same plane with no file.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, fsyncSync: vi.fn(actual.fsyncSync) };
});

import { existsSync, fsyncSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createMockDecompositionProvider,
  createRecordedWorkerProvider,
  runSociety,
} from "./society-runtime.js";
import type { SocietyCandidate, SocietyRuntimeOptions } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  {
    id: "agent-alpha",
    name: "Alpha",
    capabilities: "research gather information explore planning",
  },
  { id: "agent-beta", name: "Beta", capabilities: "implement write code build execute" },
];

function options(durableDispatch: SocietyRuntimeOptions["durableDispatch"]): SocietyRuntimeOptions {
  return {
    roles: [
      { name: "researcher", description: "research planning", required: true },
      { name: "implementer", description: "implement write code", required: true },
    ],
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider([
      {
        id: "subtask-1",
        objective: "Explore and gather information",
        role: "explore",
        dependsOn: [],
        successCriterion: "information gathered",
      },
      {
        id: "subtask-2",
        objective: "Implement based on research",
        role: "implement",
        dependsOn: ["subtask-1"],
        successCriterion: "implementation complete",
      },
    ]),
    workerProvider: createRecordedWorkerProvider([
      { subtaskId: "subtask-1", response: "artifact-for-subtask-1" },
      { subtaskId: "subtask-2", response: "artifact-for-subtask-2" },
    ]),
    termination: {
      maxRounds: 10,
      maxMessages: 100,
      maxWallClockMs: 60_000,
      maxStallRounds: 3,
      perSubtaskMs: 15_000,
    },
    maxPeerRounds: 0,
    ...(durableDispatch !== undefined ? { durableDispatch } : {}),
  };
}

let cwd: string;
let previousCwd: string;

beforeEach(() => {
  previousCwd = process.cwd();
  cwd = mkdtempSync(path.join(tmpdir(), "omega-ref2437-fsync-"));
  process.chdir(cwd);
  vi.mocked(fsyncSync).mockClear();
});

afterEach(() => {
  process.chdir(previousCwd);
  rmSync(cwd, { recursive: true, force: true });
});

describe("society durable dispatch: fsync placement", () => {
  it("the run's own default queue file is written without fsyncSync", async () => {
    const result = await runSociety(
      "Explore and then implement a solution",
      CANDIDATES,
      { societyId: "own-file" },
      options(undefined),
    );
    expect(result.durableDispatch?.queueFilePath).toContain(
      path.join(".omega", "societies", "own-file"),
    );
    expect(result.durableDispatch?.leased).toBe(2);
    expect(result.durableDispatch?.errors).toEqual([]);
    expect(vi.mocked(fsyncSync).mock.calls.length).toBe(0);
  }, 20_000);

  it("a caller's queueFilePath keeps its documented fsync per event", async () => {
    const queueFilePath = path.join(cwd, "caller", "queue.jsonl");
    const result = await runSociety(
      "Explore and then implement a solution",
      CANDIDATES,
      { societyId: "caller-file" },
      options({ enabled: true, queueFilePath }),
    );
    expect(result.durableDispatch?.queueFilePath).toBe(queueFilePath);
    expect(result.durableDispatch?.completed).toBe(result.durableDispatch?.leased);
    expect(vi.mocked(fsyncSync).mock.calls.length).toBeGreaterThan(0);
  }, 20_000);

  it("inMemory runs the plane with no file and no fsync", async () => {
    const result = await runSociety(
      "Explore and then implement a solution",
      CANDIDATES,
      { societyId: "memory-run" },
      options({ inMemory: true }),
    );
    expect(result.durableDispatch).toBeDefined();
    expect(result.durableDispatch?.queueFilePath).toBeUndefined();
    expect(result.durableDispatch?.submitted).toBe(2);
    expect(result.durableDispatch?.leased).toBe(2);
    expect(result.durableDispatch?.errors).toEqual([]);
    expect(
      existsSync(path.join(cwd, ".omega", "societies"))
        ? readdirSync(path.join(cwd, ".omega", "societies"))
        : [],
    ).toEqual([]);
    expect(vi.mocked(fsyncSync).mock.calls.length).toBe(0);
  }, 20_000);

  it("inMemory refuses a queueFilePath or resume", async () => {
    await expect(
      runSociety(
        "goal",
        CANDIDATES,
        { societyId: "bad" },
        options({ inMemory: true, queueFilePath: path.join(cwd, "q.jsonl") }),
      ),
    ).rejects.toThrow(TypeError);
    await expect(
      runSociety(
        "goal",
        CANDIDATES,
        { societyId: "bad" },
        options({ inMemory: true, resume: true }),
      ),
    ).rejects.toThrow(TypeError);
  });
});
