import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import {
  createOmega, FileOmegaDurableTaskJournalStore, InMemoryDurableRunStore, InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore, type AgentSpec, type ModelProvider, type ToolExecutionContext
} from "@omega/core";
import { expect, it } from "vitest";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { buildOrchestrationScriptCard } from "./orchestration-script-card.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { captureOrchestrationRoster, loadOrchestrationReplay, orchestrationScriptHash } from "./orchestration-script-journal.js";
import { createBackgroundLaneLauncher } from "./orchestration-script-lanes.js";
import { orchestrationBwrapSeccompProgram } from "./orchestration-script-launcher.js";
import { orchestrationSeccompProfile } from "./orchestration-script-launcher-docker.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { FakeLaneLauncher, RUN_A, TEST_ROSTER, runTestScript, startTestRun, waitUntil } from "./orchestration-script.test-helper.js";

const scratch = path.resolve(import.meta.dirname, "../../../../.omega");
async function createScratch(prefix: string): Promise<string> {
  await mkdir(scratch, { recursive: true });
  return mkdtemp(path.join(scratch, prefix));
}

const editedRoster = () => TEST_ROSTER.map((entry) => entry.id === "scout" ? { ...entry, instructions: "Edited instructions." } : entry);

it.each([false, true])("returns the slot of a detached lane refused before dispatch (different runtime: %s)", async (differentRuntime) => {
  const workspaceRoot = await createScratch("detached-refusal-");
  let release!: () => void;
  const blocker = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  let roster = TEST_ROSTER;
  const getSubagents = () => roster;
  const provider: ModelProvider = {
    id: "fixture", supports: ["text"], async generate() {
      if (++calls === 1) await blocker;
      return { content: "fixture answer", usage: { inputTokens: 1, outputTokens: 1 } };
    }
  };
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = { id: "chat", name: "Chat", model: provider.id, instructions: "fixture", tools: [] };
  const sessionRecord = await sessionStore.create({ agent, input: { input: "" } });
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}), app, provider, memory, tools: [],
    io: { stdout: { write: () => true }, env: {} }, isTty: false, json: false,
    sessionStore, sessionRecord, sessionId: "fixture", projectId: "project", workspaceRoot,
    getAgentSpec: () => agent, getHistory: () => [], getSubagents, approvedCommandPrefixes: () => [], maxRetries: 0, sleep: async () => {}
  });
  try {
    expect(await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "Hold the gate." })).toMatchObject({ ok: true });
    await waitUntil(() => calls === 1);
    const script = 'return await agent("Test the gate", { agent: "scout" });';
    const journalPath = path.join(workspaceRoot, "journal.json");
    const laneOptions = { runId: RUN_A, journalPath, carryHistory: false };
    const launcher = createBackgroundLaneLauncher(runtime, laneOptions);
    const extra = {
      getRoster: getSubagents,
      approval: { scriptSha256: orchestrationScriptHash(script), rosterBinding: captureOrchestrationRoster(roster) },
      resume: { sessionId: "fixture", principalId: "operator" }
    };
    const input = { script, limits: { maxAgents: 1 }, extra };
    const { handle, journal } = await startTestRun({ ...input, launcher, journal: new FileOmegaDurableTaskJournalStore(journalPath) });
    await waitUntil(() => runtime.getBackgroundTasks().length === 2);
    launcher.setAbortMode?.("detach");
    handle.abort("wait_elapsed");
    expect(await handle.settled).toMatchObject({ status: "paused", reason: "wait_elapsed" });
    roster = editedRoster();
    release();
    const detached = runtime.getBackgroundTasks()[1]!;
    await detached.promise;
    expect(detached).toMatchObject({ status: "failed", scriptLaneRefusal: { dispatchAdmitted: false } });
    expect(calls).toBe(1);
    roster = TEST_ROSTER;
    const resumedRuntime = differentRuntime
      ? { ...runtime, getBackgroundTasks: () => runtime.getBackgroundTasks().filter((task) => task !== detached) }
      : runtime;
    const resumed = await runTestScript({ ...input, journal, launcher: createBackgroundLaneLauncher(resumedRuntime, laneOptions) });
    expect([resumed.status, resumed.reason, resumed.result]).toEqual(["done", undefined, "fixture answer"]);
    expect(calls).toBe(2);
    expect(await loadOrchestrationReplay(journal, RUN_A, { retryFailed: true })).toMatchObject({ journaledLanes: 1 });
  } finally {
    release();
    await Promise.allSettled(runtime.getBackgroundTasks().map((task) => task.promise));
    await rm(workspaceRoot, { force: true, recursive: true });
  }
});

function autoTool(getSubagents: () => typeof TEST_ROSTER) {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const launcher = new FakeLaneLauncher();
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getSubagents, getLauncher: () => launcher, openJournal: () => journal,
    newRunId: () => RUN_A, host: createInlineInterpreterHost(), env: {}
  });
  return { journal, launcher, tool };
}

it("carries the automatically approved roster into a full-access resume", async () => {
  let roster = TEST_ROSTER;
  const { journal, launcher, tool } = autoTool(() => roster);
  const input = { script: 'return await agent("fixture", { agent: "scout" });', maxAgents: 2 };
  const execute = (toolCallId: string, args: typeof input & { runId?: string }) =>
    tool.execute(args, { toolCallId, sessionId: "one-chat", userId: "one-user" } as ToolExecutionContext);
  expect(await execute("auto-fixture-first", input)).toMatchObject({ status: "done" });
  const replay = await loadOrchestrationReplay(journal, RUN_A, { retryFailed: true });
  expect.soft(replay.headers).toMatchObject([{ approver: "auto", approvedRoster: captureOrchestrationRoster(roster) }]);
  roster = editedRoster();
  const resumed = await execute("auto-fixture-resume", { ...input, runId: RUN_A });
  expect.soft(launcher.launches).toHaveLength(1);
  expect(resumed).toMatchObject({ status: "refused", reason: "agent_definition_changed" });
});

it("returns a stopped-before-dispatch slot if its reservation write finishes after the stop grace", async () => {
  const dir = await createScratch("late-reservation-");
  let unblock!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>((resolve) => { unblock = resolve; });
  const writing = new Promise<void>((resolve) => { entered = resolve; });
  try {
    const file = path.join(dir, "journal.json");
    const journal = new class extends FileOmegaDurableTaskJournalStore {
      override async save(...args: Parameters<FileOmegaDurableTaskJournalStore["save"]>) {
        const saved = await super.save(...args);
        if (saved.stepKind === "activity" && saved.status === "started") {
          entered();
          await blocked;
        }
        return saved;
      }
    }(file);
    const launcher = new FakeLaneLauncher();
    const input = { script: "return await agent('x');", limits: { maxAgents: 1 }, launcher };
    const { handle } = await startTestRun({ ...input, journal });
    await writing;
    handle.abort("aborted");
    expect(await handle.settled).toMatchObject({ status: "paused", reason: "aborted" });
    unblock();
    await waitUntil(() => !existsSync(path.join(dir, "run.lock")));
    expect(launcher.launches).toHaveLength(0);
    const { status, reason, result } = await runTestScript({ ...input, journal: new FileOmegaDurableTaskJournalStore(file) });
    expect([status, reason, result]).toEqual(["done", undefined, "answer:x"]);
  } finally {
    unblock();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

it("denies timed POSIX message queue operations in both Linux sandbox profiles", () => {
  const syscalls = { x64: [242, 243], arm64: [182, 183] } as const;
  for (const arch of ["x64", "arm64"] as const) {
    const profile = orchestrationSeccompProfile(arch);
    if (profile === undefined) throw new Error(`No Docker seccomp profile for ${arch}`);
    expect(profile.defaultAction).toBe("SCMP_ACT_ERRNO");
    for (const syscall of ["mq_timedsend", "mq_timedreceive"]) {
      expect(profile.syscalls.flatMap((rule) => rule.names)).not.toContain(syscall);
    }
    // The bwrap program's decision for each call, by a minimal classic-BPF walk (no argument reads reach these calls).
    const bytes = Buffer.from(orchestrationBwrapSeccompProgram(arch));
    const decide = (nr: number): number => {
      let acc = 0;
      for (let pc = 0; pc * 8 < bytes.length; pc += 1) {
        const offset = pc * 8, k = bytes.readUInt32LE(offset + 4);
        switch (bytes.readUInt16LE(offset)) {
          case 0x20: acc = k === 4 ? (arch === "x64" ? 0xc000_003e : 0xc000_00b7) : k === 0 ? nr : 0; break;
          case 0x15: pc += bytes.readUInt8(offset + (acc === k ? 2 : 3)); break;
          case 0x35: pc += bytes.readUInt8(offset + (acc >= k ? 2 : 3)); break;
          case 0x54: acc = (acc & k) >>> 0; break;
          case 0x06: return k;
          default: throw new Error(`unexpected BPF opcode at instruction ${pc}`);
        }
      }
      throw new Error("the BPF program returned no decision");
    };
    expect.soft(syscalls[arch].filter((nr) => decide(nr) !== 0x0005_0001), arch).toEqual([]);
  }
});

it("documents distinct args limits for the card and full-access execution", async () => {
  const { tool } = autoTool(() => TEST_ROSTER);
  const input = { script: "return args.length;", args: "x".repeat(32 * 1024) };
  expect(buildOrchestrationScriptCard(input, { env: {} })).toMatchObject({ ok: false, reason: "args_too_large" });
  const context = { sessionId: "one-chat", userId: "one-user" } as ToolExecutionContext;
  expect(await tool.execute(input, context)).toMatchObject({ ok: true, status: "done", result: input.args.length });
  expect(await tool.execute({ ...input, args: "x".repeat(64 * 1024) }, context)).toMatchObject({ ok: false, reason: "args_too_large" });

  const doc = readFileSync(new URL("../../../../docs/public-docs/chat/orchestration-script-runs.md", import.meta.url), "utf8");
  const refusal = doc.split("\n").find((line) => /^\|\s*`args_too_large`\s*\|/.test(line));
  expect(refusal).toEqual(expect.stringMatching(/32768-byte cap.*approval card.*JSON with 2-space indent/));
  expect(refusal).toEqual(expect.stringMatching(/Without a card.*64 KiB.*compact JSON/));
});
