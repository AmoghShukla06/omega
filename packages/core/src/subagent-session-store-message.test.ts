import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileSubagentSessionStore,
  InMemorySubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  type CommandSubagentRunner,
  type SubagentRunInput,
  type SubagentRunResult,
  type SubagentSessionRecord,
  type SubagentSessionStore
} from "./index.js";

// A refused session keeps its code, refusal marker and plain message through a store's save and get, in memory and on disk.

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
});
const tmp = async () => { const dir = await mkdtemp(path.join(tmpdir(), "omega-subagent-store-")); dirs.push(dir); return dir; };

const MESSAGE = "Subagent not started: this spawn would be depth 4, past the limit of 3. Set maxDepth higher, or Infinity, to allow deeper chains.";
const profile = createShellSubagentProfile({ id: "p", name: "P", command: "true", args: [] });
const sandbox = new LocalSandbox(process.cwd());

function refused(overrides: Partial<SubagentSessionRecord> = {}): SubagentSessionRecord {
  return {
    id: "subagent_session_refused", supervisorId: "supervisor", supervisorProcessId: 1, task: "t", profileId: "p", profileName: "P",
    runtime: "shell", status: "failed", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:00:00.000Z", budget: { maxDurationMs: 1000 }, error: "subagent_depth_limit", message: MESSAGE,
    metadata: { refusal: "subagent_depth_limit" }, ...overrides
  };
}

function result(input: SubagentRunInput): SubagentRunResult {
  return {
    id: "run_x", profileId: input.profile.id, profileName: input.profile.name, runtime: input.profile.runtime, status: "succeeded",
    command: "true", args: [], cwd: ".", startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:00.000Z", durationMs: 0, exitCode: 0,
    stdout: "", stderr: "", timedOut: false, cancelled: false, timeoutMs: 1000, summary: "ok",
    evidence: { commandLine: ["true"], sandboxMode: "none", taskPreview: "t", stdoutPreview: "", stderrPreview: "", stdoutBytes: 0, stderrBytes: 0 }
  } as unknown as SubagentRunResult;
}

async function refusedBySupervisor(store: SubagentSessionStore): Promise<SubagentSessionRecord> {
  const waiting: (() => void)[] = [];
  const started: string[] = [];
  const runner = {
    defaultTimeoutMs: 1000,
    run: (input: SubagentRunInput) => new Promise<SubagentRunResult>((resolve) => { waiting.push(() => resolve(result(input))); })
  } as unknown as CommandSubagentRunner;
  const supervisor = new SubagentSupervisor({ runner, store });
  cleanups.push(async () => {
    for (const resolve of waiting.splice(0)) resolve();
    await Promise.allSettled(started.map((id) => supervisor.wait(id)));
    supervisor.dispose();
  });
  let parent: Record<string, string> = { runId: "root" };
  let session = await supervisor.start({ task: "t", profile, sandbox, parent });
  started.push(session.id);
  for (let depth = 2; depth <= 4; depth += 1) {
    parent = { runId: "root", subagentSessionId: session.id };
    session = await supervisor.start({ task: "t", profile, sandbox, parent });
    if (session.status !== "failed") started.push(session.id);
  }
  return (await store.get(session.id))!;
}

describe("subagent session stores keep a refusal message", () => {
  it("a file store returns the message it saved", async () => {
    const store = new FileSubagentSessionStore(path.join(await tmp(), "sessions.json"));
    await store.save(refused());
    const back = await store.get("subagent_session_refused");
    expect(back?.error).toBe("subagent_depth_limit");
    expect(back?.message).toBe(MESSAGE);
  });

  it("a file store keeps the message across an update and in a listing", async () => {
    const store = new FileSubagentSessionStore(path.join(await tmp(), "sessions.json"));
    await store.save(refused());
    await store.update("subagent_session_refused", (record) => ({ ...record, updatedAt: "2026-01-02T00:00:00.000Z" }));
    expect((await store.list()).map((record) => record.message)).toEqual([MESSAGE]);
  });

  it("a memory store and a file store hold the same refused record", async () => {
    const memory = new InMemorySubagentSessionStore();
    const file = new FileSubagentSessionStore(path.join(await tmp(), "sessions.json"));
    const fromMemory = await refusedBySupervisor(memory);
    const fromFile = await refusedBySupervisor(file);
    for (const record of [fromMemory, fromFile]) {
      expect(record.status).toBe("failed");
      expect(record.error).toBe("subagent_depth_limit");
      expect(record.metadata).toMatchObject({ refusal: "subagent_depth_limit" });
      expect(record.message).toBe(MESSAGE);
    }
  });

  it("an admitted session has no message after a file round trip", async () => {
    const store = new FileSubagentSessionStore(path.join(await tmp(), "sessions.json"));
    const { error: _error, message: _message, ...admitted } = refused({ status: "running" });
    await store.save({ ...admitted, id: "subagent_session_admitted" });
    const back = await store.get("subagent_session_admitted");
    expect(back).toBeDefined();
    expect(Object.hasOwn(back!, "message")).toBe(false);
  });
});
