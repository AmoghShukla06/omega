import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FileOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskJournalStore,
  type JsonObject,
  type OmegaDurableTaskJournalStore,
  type ToolExecutionContext
} from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createChatActiveTurnCommandQueue } from "./active-turn-command-queue.js";
import { createLaneFixture, fail, RESEARCHER, ScriptedProvider, settle } from "./lane-runtime-fixture.test-helper.js";
import { recordOrchestrationScriptApproval } from "./orchestration-script-approval.js";
import { buildOrchestrationScriptCard } from "./orchestration-script-card.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { ORCHESTRATION_SCRIPT_JOURNAL_TASK_ID, orchestrationJournalPath, orchestrationRunLockPath } from "./orchestration-script-journal.js";
import { createBackgroundLaneLauncher, type OrchestrationBackgroundRuntime, type OrchestrationLaneLauncher } from "./orchestration-script-lanes.js";
import { createOrchestrationRunRegistry } from "./orchestration-script-registry.js";
import { loadOrchestrationScriptParser } from "./orchestration-script-scan.js";
import { createOrchestrationScriptSlashCommands } from "./orchestration-script-slash.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { RUN_A, waitUntil } from "./orchestration-script.test-helper.js";

const SCRIPT = 'const answer = await agent("inspect the fixture"); log(answer); return answer;';
const roots: string[] = [];

async function workspace() {
  const omega = fileURLToPath(new URL("../../../../.omega/", import.meta.url));
  await mkdir(omega, { recursive: true });
  const root = await mkdtemp(path.join(omega, "lane-lifecycle-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { release, promise };
}

function heldAnswer(answer: string) {
  const hold = latch();
  const provider = new ScriptedProvider([async () => {
    await hold.promise;
    return { content: answer };
  }]);
  return { provider, release: hold.release };
}

function buildTool(root: string, runtime: OrchestrationBackgroundRuntime, options: {
  journal?: OmegaDurableTaskJournalStore;
  sessionId?: string;
  getLauncher?: Parameters<typeof createOrchestrationScriptTool>[0]["getLauncher"];
} = {}) {
  const runs = createOrchestrationRunRegistry();
  const journalPath = (runId: string) => orchestrationJournalPath(root, runId);
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher: options.getLauncher ?? ((lanes) => createBackgroundLaneLauncher(runtime, lanes)),
    getSubagents: () => [RESEARCHER],
    openJournal: (runId) => options.journal ?? new FileOmegaDurableTaskJournalStore(journalPath(runId)),
    journalPath,
    host: createInlineInterpreterHost(),
    env: {},
    newRunId: () => RUN_A,
    runs
  });
  return {
    runs,
    execute: (input: JsonObject = {}, signal?: AbortSignal, toolCallId?: string) =>
      tool.execute({ script: SCRIPT, ...input }, { signal, sessionId: options.sessionId ?? "chat-a", userId: "fixture-operator", toolCallId } as ToolExecutionContext)
  };
}

function slash(root: string, runs: ReturnType<typeof buildTool>["runs"] | undefined, json = true) {
  const output: string[] = [];
  const io = { stdout: { write: (chunk: string) => { output.push(chunk); return true; } } };
  const [command] = createOrchestrationScriptSlashCommands({ workspaceRoot: root, getRuns: () => runs, json, io });
  return async (action: string) => {
    output.length = 0;
    await command!.run(`/scripts ${action}`, undefined);
    return json ? JSON.parse(output.join("")).scripts : output.join("");
  };
}

function pauseSave(journal: OmegaDurableTaskJournalStore, stepId: string) {
  const entered = latch();
  const gate = latch();
  const save = journal.save.bind(journal);
  vi.spyOn(journal, "save").mockImplementation(async (record) => {
    if (record.stepId === stepId) {
      entered.release();
      await gate.promise;
    }
    return save(record);
  });
  return { entered: entered.promise, release: gate.release };
}

function pauseLaunchCheckpoint(fixture: Awaited<ReturnType<typeof createLaneFixture>>) {
  const entered = latch();
  const gate = latch();
  const update = fixture.sessionStore.update.bind(fixture.sessionStore);
  let blocked = false;
  vi.spyOn(fixture.sessionStore, "update").mockImplementation(async (id, changes) => {
    if (!blocked && changes.metadata?.backgroundTasks !== undefined) {
      blocked = true;
      entered.release();
      await gate.promise;
    }
    return update(id, changes);
  });
  return { entered: entered.promise, release: gate.release };
}

it("rejects a second chat's execution of the same live workspace journal without blocking a different workspace", async () => {
  const root = await workspace();
  const unrelatedRoot = await workspace();
  const answer = heldAnswer("from chat A");
  const a = await createLaneFixture({ provider: answer.provider, workspaceRoot: root });
  const bProvider = new ScriptedProvider([() => ({ content: "from chat B" })]);
  const b = await createLaneFixture({ provider: bProvider, workspaceRoot: root });
  const first = buildTool(root, a.runtime).execute();
  try {
    await waitUntil(() => answer.provider.requests.length === 1);
    await expect(buildTool(root, b.runtime).execute({ runId: RUN_A })).resolves.toMatchObject({ reason: "run_in_progress" });
    const alias = path.join(unrelatedRoot, "alias");
    await symlink(root, alias, "junction");
    await expect(buildTool(alias, b.runtime).execute({ runId: RUN_A })).resolves.toMatchObject({ reason: "run_in_progress" });
    expect(b.runtime.tasks).toEqual([]);
    await expect(buildTool(unrelatedRoot, b.runtime).execute()).resolves.toMatchObject({ runId: RUN_A, status: "done", result: "from chat B" });
    answer.release();
    await expect(first).resolves.toMatchObject({ status: "done", result: "from chat A" });
  } finally {
    answer.release();
    await first;
    await Promise.all([settle(a.runtime), settle(b.runtime)]);
  }
});

it.each(["answer", "cancel"])("a different chat adopts a detached lane in its original runtime and can %s it there", async (action) => {
  await loadOrchestrationScriptParser();
  const root = await workspace();
  const answer = heldAnswer("original lane answer");
  const a = await createLaneFixture({ provider: answer.provider, workspaceRoot: root });
  const bProvider = new ScriptedProvider([() => ({ content: "duplicate answer" })]);
  const b = await createLaneFixture({ provider: bProvider, workspaceRoot: root });
  const secondTool = buildTool(root, b.runtime, { sessionId: "chat-b" });
  let second: ReturnType<typeof secondTool.execute> | undefined;
  const abort = new AbortController();
  try {
    await expect(buildTool(root, a.runtime).execute({ waitMs: 250 })).resolves.toMatchObject({ status: "paused", reason: "wait_elapsed" });
    expect(a.runtime.tasks[0]?.status).toBe("running");
    const originLookup = vi.spyOn(a.runtime, "getBackgroundTasks");
    const callId = `adopt-detached-lane-${action}`;
    const card = buildOrchestrationScriptCard({ script: SCRIPT, runId: RUN_A }, { env: {} });
    if (!card.ok) throw new Error(card.reason);
    recordOrchestrationScriptApproval(callId, card, { sessionId: "chat-b", principalId: "user:fixture-operator" });
    second = secondTool.execute({ runId: RUN_A }, abort.signal, callId);
    await waitUntil(() => originLookup.mock.calls.length > 0 || bProvider.requests.length > 0, 2_000);
    expect(b.runtime.tasks).toEqual([]);
    await expect(slash(root, secondTool.runs)(`inspect ${RUN_A}`)).resolves.toMatchObject({
      run: { steps: [{ attempt: 1, status: "started", laneTaskId: "bg-1" }] }
    });
    if (action === "cancel") {
      abort.abort();
      await expect(second).resolves.toMatchObject({ status: "paused", reason: "aborted" });
      expect(a.runtime.tasks[0]?.status).toBe("cancelled");
    } else {
      answer.release();
      await expect(second).resolves.toMatchObject({ status: "done", result: "original lane answer" });
    }
    expect(a.runtime.tasks).toHaveLength(1);
  } finally {
    abort.abort();
    answer.release();
    await second;
    await Promise.all([settle(a.runtime), settle(b.runtime)]);
  }
});

it.each(["turn", "registry"])("keeps %s cancellation sticky when waitMs elapses during the launch checkpoint", async (source) => {
  const root = await workspace();
  const answer = heldAnswer("discard this answer");
  const a = await createLaneFixture({ provider: answer.provider, workspaceRoot: root });
  const checkpoint = pauseLaunchCheckpoint(a);
  let setMode: ((mode: "cancel" | "detach") => void) | undefined;
  const modeCalls: string[] = [];
  const tool = buildTool(root, a.runtime, { getLauncher(lanes) {
    const launcher = createBackgroundLaneLauncher(a.runtime, lanes);
    setMode = launcher.setAbortMode?.bind(launcher);
    return { ...launcher, setAbortMode(mode) { modeCalls.push(mode); setMode?.(mode); } };
  } });
  const abort = new AbortController();
  const active = tool.execute({ waitMs: 250 }, abort.signal);
  try {
    await checkpoint.entered;
    await waitUntil(() => answer.provider.requests.length === 1);
    if (source === "turn") abort.abort();
    else expect(tool.runs.cancel(RUN_A)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    checkpoint.release();
    await expect(active).resolves.toMatchObject({ status: "paused", reason: source === "turn" ? "aborted" : "cancelled" });
    expect(modeCalls).toEqual(["cancel"]);
    expect(a.runtime.tasks[0]?.status).toBe("cancelled");
  } finally {
    checkpoint.release();
    answer.release();
    await active;
    await settle(a.runtime);
  }
}, 15_000);

it.each(["after detach", "after detach in text mode", "during final save", "before adoption"])("/scripts cancel stops and counts detached lanes %s", async (when) => {
  const root = await workspace();
  const script = 'return await parallel(["one", "two"], (prompt) => agent(prompt));';
  const answer = latch();
  const respond = async () => { await answer.promise; return { content: "detached answer" }; };
  const provider = new ScriptedProvider([respond, respond]);
  const a = await createLaneFixture({ provider, workspaceRoot: root });
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const tool = buildTool(root, a.runtime, { journal });
  const final = when === "during final save" ? pauseSave(journal, "run/final/1") : undefined;
  const first = tool.execute({ script, waitMs: 250 });
  const detached = when.startsWith("after detach");
  let header: ReturnType<typeof pauseSave> | undefined;
  let second: ReturnType<typeof tool.execute> | undefined;
  try {
    if (final !== undefined) await final.entered;
    else await expect(first).resolves.toMatchObject({ status: "paused", reason: "wait_elapsed" });
    if (when === "before adoption") {
      header = pauseSave(journal, "run/attempt/2");
      second = tool.execute({ script, runId: RUN_A });
      await header.entered;
    }
    if (when === "after detach") {
      const records = await journal.list({ taskId: ORCHESTRATION_SCRIPT_JOURNAL_TASK_ID, epochId: RUN_A });
      expect(records.filter((record) => record.stepKind === "activity").map((record) => record.status)).toEqual(["started", "started"]);
      await expect(slash(await workspace(), undefined)(`cancel ${RUN_A}`)).resolves.toMatchObject({ ok: false, reason: "not_running" });
    }
    expect(a.runtime.tasks.map((task) => task.status)).toEqual(["running", "running"]);
    const json = when !== "after detach in text mode";
    const stopped = slash(root, detached ? undefined : tool.runs, json)(`cancel ${RUN_A}`);
    header?.release();
    final?.release();
    if (json) {
      await expect(stopped).resolves.toMatchObject({ ok: true, lanesStopping: 2, ...(detached ? { liveInSession: false } : {}) });
    } else {
      await expect(stopped).resolves.toBe(`Cancelling ${RUN_A}: 2 lanes stopping.\nNo live script run for ${RUN_A} in this session; cancellation was sent to its background lanes.\n`);
    }
    expect(a.runtime.tasks.map((task) => task.status)).toEqual(["cancelled", "cancelled"]);
    if (second !== undefined) await expect(second).resolves.toMatchObject({ status: "paused", reason: "cancelled" });
  } finally {
    header?.release();
    final?.release();
    answer.release();
    await first;
    await second;
    await settle(a.runtime);
  }
});

it("prevents an older attempt from cancelling a lane after another launcher adopts it", async () => {
  const root = await workspace();
  const answer = heldAnswer("adopted answer");
  const a = await createLaneFixture({ provider: answer.provider, workspaceRoot: root });
  const checkpoint = pauseLaunchCheckpoint(a);
  const cancel = vi.spyOn(a.runtime, "cancelBackgroundTask");
  const lookup = vi.spyOn(a.runtime, "getBackgroundTasks");
  const abort = new AbortController();
  const journalPath = orchestrationJournalPath(root, RUN_A);
  const launch = vi.fn<OrchestrationLaneLauncher["launch"]>();
  const tool = buildTool(root, a.runtime, { getLauncher(lanes) {
    const launcher = createBackgroundLaneLauncher(a.runtime, lanes);
    return { ...launcher, launch: launch.mockImplementation(launcher.launch) };
  } });
  const first = tool.execute({}, abort.signal);
  let adopted: ReturnType<OrchestrationLaneLauncher["launch"]> | undefined;
  try {
    await checkpoint.entered;
    await waitUntil(() => answer.provider.requests.length === 1);
    abort.abort();
    await expect(first).resolves.toMatchObject({ status: "paused", reason: "aborted", counts: { running: 1 } });
    // A second driver cannot enter while the first launch still holds the journal lock.
    await expect(tool.execute({ runId: RUN_A })).resolves.toMatchObject({ status: "refused", reason: "run_locked" });

    // Exercise the overlapping ownership handoff at the launcher boundary instead.
    const priorLookups = lookup.mock.calls.length;
    const adoption = createBackgroundLaneLauncher(a.runtime, { runId: RUN_A, journalPath, carryHistory: false });
    adopted = adoption.launch(launch.mock.calls[0]![0], new AbortController().signal);
    await waitUntil(() => lookup.mock.calls.length > priorLookups);
    checkpoint.release();
    await expect(launch.mock.results[0]!.value).resolves.toMatchObject({ status: "detached" });
    expect(cancel).not.toHaveBeenCalled();
    expect(a.runtime.tasks[0]?.status).toBe("running");
    answer.release();
    await expect(adopted).resolves.toMatchObject({ status: "succeeded", text: "adopted answer" });

    await waitUntil(() => !existsSync(orchestrationRunLockPath(journalPath)));
    await expect(tool.execute({ runId: RUN_A })).resolves.toMatchObject({ status: "done", result: "adopted answer" });
    expect(answer.provider.requests).toHaveLength(1);
  } finally {
    checkpoint.release();
    answer.release();
    await first;
    await adopted;
    await settle(a.runtime);
  }
}, 15_000);

it("refuses both /resume-task and external relaunch for a failed script lane", async () => {
  const root = await workspace();
  const provider = new ScriptedProvider([fail("fixture lane failed")]);
  const a = await createLaneFixture({ provider, workspaceRoot: root });
  try {
    await expect(buildTool(root, a.runtime).execute()).resolves.toMatchObject({ status: "failed" });
    const text = await a.runtime.resumeBackgroundTask("bg-1", false);
    expect(text).toContain("Not resumed: bg-1 — script lanes answer a journaled step and cannot be resumed in place (script_lane, status failed).");
    expect(JSON.parse(await a.runtime.resumeBackgroundTask("bg-1", true))).toMatchObject({
      resumeTask: { ok: false, id: "bg-1", reason: "script_lane", status: "failed" }
    });
    const externalBody = vi.fn(async () => ({ status: "done" as const }));
    await expect(a.runtime.relaunchExternalLane("bg-1", { target: "workflow", task: "replace answer", run: externalBody }))
      .resolves.toEqual({ ok: false, reason: "script_lane" });
    expect(externalBody).not.toHaveBeenCalled();
    expect(provider.requests).toHaveLength(1);
    expect(a.runtime.tasks[0]?.status).toBe("failed");
  } finally {
    await settle(a.runtime);
  }
});

it("dispatches /scripts list, inspect, and cancel immediately from the active line-mode queue", async () => {
  const root = await workspace();
  const answer = heldAnswer("discard this answer");
  const a = await createLaneFixture({ provider: answer.provider, workspaceRoot: root });
  const tool = buildTool(root, a.runtime);
  const output: string[] = [];
  const io = { stdout: { write: (chunk: string) => { output.push(chunk); return true; } } };
  const slashRegistry = new ChatSlashRegistry<{ pendingTurnInput: string | undefined }>();
  const slashCtx: { pendingTurnInput: string | undefined } = { pendingTurnInput: undefined };
  for (const command of createOrchestrationScriptSlashCommands<typeof slashCtx>({ io, json: true, workspaceRoot: root, getRuns: () => tool.runs })) {
    slashRegistry.register(command);
  }
  const dispatched: Promise<boolean>[] = [];
  const queue = createChatActiveTurnCommandQueue({ io, json: true, slashCtx, slashRegistry, stopCommands: new Set(["/stop", "/cancel"]),
    onImmediateCommand: async (line) => { const pending = slashRegistry.dispatch(line, slashCtx); dispatched.push(pending); await pending; }
  });
  const abort = new AbortController();
  const detach = queue.attachTurnAbort(abort);
  const active = tool.execute({}, abort.signal);
  try {
    await waitUntil(() => answer.provider.requests.length === 1);
    for (const action of ["list", "inspect", "cancel"]) {
      const command = action === "list" ? "/scripts list" : `/scripts ${action} ${RUN_A}`;
      output.length = 0;
      expect(queue.onBufferedLine(command)).toBe("consume");
      expect(queue.snapshot().totals.afterTurnCommands).toBe(0);
      await dispatched.at(-1);
      expect(JSON.parse(output.join("")).scripts).toMatchObject({ ok: true, action });
    }
    await expect(active).resolves.toMatchObject({ status: "paused", reason: "cancelled" });
    expect(a.runtime.tasks[0]?.status).toBe("cancelled");
    expect(abort.signal.aborted).toBe(false);
  } finally {
    detach();
    abort.abort();
    answer.release();
    await active;
    await settle(a.runtime);
  }
});
