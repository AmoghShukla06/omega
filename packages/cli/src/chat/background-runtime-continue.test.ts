import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore } from "@omega/core";
import { formatBackgroundArtifact } from "./background-tasks.js";
import { prepareBackgroundWorktree } from "./background-worktrees.js";
import { persistBackgroundTaskRecords, type ChatSessionBackgroundTaskRecord } from "./session-controls.js";
import {
  callTool, CODER, createLaneFixture, readFixtureTool, reply, RESEARCHER, ScriptedProvider, settle,
} from "./lane-runtime-fixture.test-helper.js";

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function tempRepo(): string {
  const repo = mkdtempSync(path.join(tmpdir(), "omega-lane-continue-"));
  cleanups.push(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "fixture@example.test"]);
  git(repo, ["config", "user.name", "fixture"]);
  writeFileSync(path.join(repo, "README.md"), "fixture\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "init"]);
  return repo;
}

async function seeded(records: readonly ChatSessionBackgroundTaskRecord[]) {
  const sessionStore = new InMemoryDurableRunStore();
  const sessionRecord = await sessionStore.create({
    agent: { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: "scripted-lane-provider" },
    input: { input: "", sessionId: "lane-session", workspaceId: "lane-project" },
    metadata: { chatSessionId: "lane-session", projectId: "lane-project" },
  });
  await persistBackgroundTaskRecords(sessionStore, sessionRecord.id, records);
  const record = (await sessionStore.list()).find((candidate) => candidate.id === sessionRecord.id)!;
  return { sessionStore, sessionRecord: record };
}

const TRANSCRIPT_PROTOCOL = "omega-chat-background-lane-transcript/v1";

describe("continueBackgroundTask", () => {
  it("continueBackgroundTask re-runs a done lane with its transcript as history and the message as input", async () => {
    const provider = new ScriptedProvider([callTool("call-1", "read_fixture"), reply("first artifact"), reply("second artifact")]);
    const fixture = await createLaneFixture({
      provider, tools: [readFixtureTool()], history: [{ role: "user", content: "synthetic parent question" }],
    });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "inspect the fixture" });
    await settle(fixture.runtime);
    const result = await fixture.runtime.continueBackgroundTask({ id: "bg-1", message: "also check the footer", source: "operator" });
    expect(result).toMatchObject({ ok: true, mode: "continued", id: "bg-1", status: "running", attempt: 2, carriedMessages: 4 });
    await settle(fixture.runtime);
    const request = provider.requests.at(-1) ?? [];
    const text = JSON.stringify(request);
    expect(text).toContain("Task: inspect the fixture");
    expect(text).toContain("first artifact");
    expect(text).not.toContain("synthetic parent question");
    const last = request.at(-1);
    expect(last?.role).toBe("user");
    expect(String(last?.content)).toContain("Continue background Researcher lane bg-1.");
    expect(String(last?.content)).toContain("Follow-up from the operator:");
    expect(String(last?.content)).toContain("also check the footer");
    expect(fixture.runtime.tasks[0]).toMatchObject({ status: "done", result: "second artifact" });
    expect(fixture.runtime.tasks).toHaveLength(1);
  });

  it("continueBackgroundTask reuses record.worktree and never prepares a new worktree", async () => {
    const repo = tempRepo();
    const prepared = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "lane-session", taskId: "bg-1" });
    if (!prepared.ok) throw new Error(`fixture worktree failed: ${prepared.reason}`);
    cleanups.push(prepared.worktree.path);
    const { sessionStore, sessionRecord } = await seeded([{
      id: "bg-1", target: "coder", task: "edit the fixture", status: "done",
      startedAt: "2026-11-26T00:00:00.000Z", completedAt: "2026-11-26T00:01:00.000Z", carriedTurns: 0,
      result: "first artifact", worktree: prepared.worktree,
    }]);
    const provider = new ScriptedProvider([reply("second artifact")]);
    const fixture = await createLaneFixture({
      provider, subagents: [RESEARCHER, CODER], workspaceRoot: repo, sessionStore, sessionRecord,
    });
    const before = git(repo, ["worktree", "list"]).trim().split("\n").length;
    const result = await fixture.runtime.continueBackgroundTask({ id: "bg-1", message: "finish it", source: "chat-agent" });
    expect(result).toMatchObject({ ok: true, mode: "continued", worktree: { path: prepared.worktree.path, branch: prepared.worktree.branch } });
    expect(git(repo, ["worktree", "list"]).trim().split("\n").length).toBe(before);
    await settle(fixture.runtime);
    const input = String(provider.requests[0]?.at(-1)?.content);
    expect(input).toContain(`Worktree path: ${prepared.worktree.path}`);
    expect(input).toContain("Follow-up from the main chat agent:");
    expect(fixture.runtime.tasks[0]?.status).toBe("done");
  });

  it("cancelling a continued lane keeps the worktree that holds the earlier attempt's work", async () => {
    const repo = tempRepo();
    const prepared = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "lane-session", taskId: "bg-1" });
    if (!prepared.ok) throw new Error(`fixture worktree failed: ${prepared.reason}`);
    cleanups.push(prepared.worktree.path);
    writeFileSync(path.join(prepared.worktree.path, "fixture-first-attempt.txt"), "first attempt\n");
    const { sessionStore, sessionRecord } = await seeded([{
      id: "bg-1", target: "coder", task: "edit the fixture", status: "done",
      startedAt: "2026-11-26T00:00:00.000Z", completedAt: "2026-11-26T00:01:00.000Z", carriedTurns: 0,
      result: "first artifact", worktree: prepared.worktree,
    }]);
    const provider = new ScriptedProvider([reply("second artifact")]);
    const fixture = await createLaneFixture({
      provider, subagents: [RESEARCHER, CODER], workspaceRoot: repo, sessionStore, sessionRecord,
    });
    await expect(fixture.runtime.continueBackgroundTask({ id: "bg-1", message: "finish it", source: "operator" }))
      .resolves.toMatchObject({ ok: true, mode: "continued" });
    await fixture.runtime.cancelBackgroundTask("bg-1", false);
    await settle(fixture.runtime);
    expect(existsSync(path.join(prepared.worktree.path, "fixture-first-attempt.txt"))).toBe(true);
    expect(fixture.runtime.tasks[0]?.worktree?.path).toBe(prepared.worktree.path);
  });

  it("continueBackgroundTask refuses a cancelled lane with a cancelled reason and leaves its worktree", async () => {
    const repo = tempRepo();
    const prepared = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "lane-session", taskId: "bg-1" });
    if (!prepared.ok) throw new Error(`fixture worktree failed: ${prepared.reason}`);
    cleanups.push(prepared.worktree.path);
    const { sessionStore, sessionRecord } = await seeded([{
      id: "bg-1", target: "coder", task: "edit the fixture", status: "cancelled",
      startedAt: "2026-11-26T00:00:00.000Z", completedAt: "2026-11-26T00:01:00.000Z", carriedTurns: 0,
      error: "cancelled by operator", worktree: prepared.worktree,
    }]);
    const provider = new ScriptedProvider([]);
    const fixture = await createLaneFixture({
      provider, subagents: [RESEARCHER, CODER], workspaceRoot: repo, sessionStore, sessionRecord,
    });
    await expect(fixture.runtime.continueBackgroundTask({ id: "bg-1", message: "more", source: "operator" }))
      .resolves.toEqual({ ok: false, id: "bg-1", reason: "cancelled", status: "cancelled" });
    expect(provider.requests).toHaveLength(0);
    expect(existsSync(prepared.worktree.path)).toBe(true);
  });

  it("releases a clean coder checkout on successful completion and refuses its continuation", async () => {
    const repo = tempRepo();
    const provider = new ScriptedProvider([reply("No edits needed.")]);
    const fixture = await createLaneFixture({ provider, subagents: [RESEARCHER, CODER], workspaceRoot: repo });
    const started = await fixture.runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "inspect the fixture without edits" });
    expect(started).toMatchObject({ ok: true, id: "bg-1" });
    await settle(fixture.runtime);
    const task = fixture.runtime.tasks[0]!;
    expect(task).toMatchObject({ status: "done", result: "No edits needed." });
    expect(task.worktree).toBeUndefined();
    expect(task.artifact?.worktree).toBeDefined();
    expect(existsSync(task.artifact!.worktree!.path)).toBe(false);
    expect(formatBackgroundArtifact(task, false)).toContain("worktree: released");
    await expect(fixture.runtime.continueBackgroundTask({ id: "bg-1", message: "more", source: "operator" }))
      .resolves.toEqual({ ok: false, id: "bg-1", reason: "worktree_released", status: "done" });
  });

  it("continueBackgroundTask refuses a write lane whose worktree was released", async () => {
    const { sessionStore, sessionRecord } = await seeded([{
      id: "bg-1", target: "coder", task: "edit the fixture", status: "done",
      startedAt: "2026-11-26T00:00:00.000Z", carriedTurns: 0, result: "first artifact",
    }]);
    const provider = new ScriptedProvider([]);
    const fixture = await createLaneFixture({ provider, subagents: [RESEARCHER, CODER], sessionStore, sessionRecord });
    await expect(fixture.runtime.continueBackgroundTask({ id: "bg-1", message: "more", source: "operator" }))
      .resolves.toEqual({ ok: false, id: "bg-1", reason: "worktree_released", status: "done" });
    expect(provider.requests).toHaveLength(0);
    await expect(fixture.runtime.continueBackgroundTask({ id: "bg-9", message: "more", source: "operator" }))
      .resolves.toEqual({ ok: false, id: "bg-9", reason: "not_found" });
    await expect(fixture.runtime.continueBackgroundTask({ id: "bg-1", message: "  ", source: "operator" }))
      .resolves.toMatchObject({ ok: false, reason: "missing_message" });
  });

  it("continueBackgroundTask appends a continue attempt to the execution receipt", async () => {
    const provider = new ScriptedProvider([callTool("call-1", "read_fixture"), reply("first"), callTool("call-2", "read_fixture"), reply("second")]);
    const fixture = await createLaneFixture({ provider, tools: [readFixtureTool()] });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "inspect the fixture" });
    await settle(fixture.runtime);
    expect(fixture.runtime.tasks[0]?.executionReceipt).not.toHaveProperty("attempts");
    await fixture.runtime.continueBackgroundTask({ id: "bg-1", message: "again", source: "operator" });
    await settle(fixture.runtime);
    const receipt = fixture.runtime.tasks[0]?.executionReceipt;
    expect(receipt?.attempts?.map((attempt) => [attempt.ordinal, attempt.kind, attempt.settled, attempt.observedResults])).toEqual([
      [1, "start", true, 1],
      [2, "continue", true, 1],
    ]);
    const [durable] = await fixture.durableTasks();
    expect(durable?.executionReceipt?.attempts).toHaveLength(2);
  });

  it("continueBackgroundTask refuses task-tree and workflow lanes", async () => {
    const provider = new ScriptedProvider([reply("first"), reply("second")]);
    const fixture = await createLaneFixture({ provider });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "one" });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "two" });
    await settle(fixture.runtime);
    const [treeLane, workflowLane] = fixture.runtime.tasks;
    treeLane!.origin = { source: "dispatch_task_tree", rootTask: "root", node: { id: "n1" } } as unknown as NonNullable<NonNullable<typeof treeLane>["origin"]>;
    workflowLane!.workflowRun = {
      protocol: "omega-chat-background-workflow-run/v1", command: "/release-notes", workflowId: "release-notes",
      workflowPath: "/tmp/fixture/release-notes.workflow.json", scope: "workspace", storePath: "/tmp/fixture/workflow-runs.json", phase: "succeeded",
    };
    await expect(fixture.runtime.continueBackgroundTask({ id: "bg-1", message: "more", source: "operator" }))
      .resolves.toMatchObject({ ok: false, reason: "task_tree_lane" });
    await expect(fixture.runtime.continueBackgroundTask({ id: "bg-2", message: "more", source: "operator" }))
      .resolves.toMatchObject({ ok: false, reason: "workflow_lane" });
    expect(provider.requests).toHaveLength(2);
  });

  it("a continued lane's transcript holds both attempts and survives restore", async () => {
    const provider = new ScriptedProvider([reply("first artifact"), reply("second artifact")]);
    const fixture = await createLaneFixture({ provider });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "inspect the fixture" });
    await settle(fixture.runtime);
    await fixture.runtime.continueBackgroundTask({ id: "bg-1", message: "follow-up text", source: "operator" });
    await settle(fixture.runtime);
    const transcript = fixture.runtime.tasks[0]?.transcript;
    expect(transcript?.attempts).toBe(2);
    expect(transcript?.messages.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(transcript?.messages[0]?.content).toContain("Task: inspect the fixture");
    expect(transcript?.messages[2]?.content).toContain("follow-up text");
    expect(transcript?.messages[3]?.content).toBe("second artifact");
    const restored = await createLaneFixture({
      provider: new ScriptedProvider([]), sessionStore: fixture.sessionStore, sessionRecord: await fixture.durable(),
    });
    expect(restored.runtime.tasks[0]?.transcript).toEqual(transcript);
  });

  it("/resume-task resumes a stale lane from its own transcript, not parent history", async () => {
    const { sessionStore, sessionRecord } = await seeded([{
      id: "bg-1", target: "researcher", task: "inspect the fixture", status: "running",
      startedAt: "2026-11-26T00:00:00.000Z", carriedTurns: 0,
      transcript: {
        protocol: TRANSCRIPT_PROTOCOL, attempts: 1, capturedAt: "2026-11-26T00:00:30.000Z",
        messages: [
          { role: "user", content: "Run this as a background Researcher lane.\nTask: inspect the fixture" },
          { role: "assistant", content: "partial synthetic finding" },
        ],
      },
    } as ChatSessionBackgroundTaskRecord]);
    const provider = new ScriptedProvider([reply("resumed")]);
    const fixture = await createLaneFixture({
      provider,
      history: [{ role: "user", content: "synthetic parent history" }],
      sessionStore,
      sessionRecord,
    });
    expect(fixture.runtime.tasks[0]?.status).toBe("stale");
    await expect(fixture.runtime.resumeBackgroundTask("bg-1", false)).resolves.toContain("bg-1 resumed");
    await settle(fixture.runtime);
    const text = JSON.stringify(provider.requests[0]);
    expect(text).toContain("partial synthetic finding");
    expect(text).not.toContain("synthetic parent history");
    expect(fixture.runtime.tasks[0]?.transcript?.attempts).toBe(2);
    expect(fixture.runtime.tasks[0]).toMatchObject({ status: "done", result: "resumed" });
  });

  it("continueBackgroundTask on a stale restored lane uses the persisted transcript", async () => {
    const { sessionStore, sessionRecord } = await seeded([{
      id: "bg-1", target: "researcher", task: "inspect the fixture", status: "running",
      startedAt: "2026-11-26T00:00:00.000Z", carriedTurns: 0,
      transcript: {
        protocol: TRANSCRIPT_PROTOCOL, attempts: 1, capturedAt: "2026-11-26T00:00:30.000Z",
        messages: [
          { role: "user", content: "Run this as a background Researcher lane.\nTask: inspect the fixture" },
          { role: "assistant", content: "partial synthetic finding" },
        ],
      },
    } as ChatSessionBackgroundTaskRecord]);
    const provider = new ScriptedProvider([reply("finished")]);
    const fixture = await createLaneFixture({ provider, sessionStore, sessionRecord });
    expect(fixture.runtime.tasks[0]?.status).toBe("stale");
    await expect(fixture.runtime.continueBackgroundTask({ id: "bg-1", message: "please finish", source: "operator" }))
      .resolves.toMatchObject({ ok: true, mode: "continued", carriedMessages: 2 });
    await settle(fixture.runtime);
    const text = JSON.stringify(provider.requests[0]);
    expect(text).toContain("partial synthetic finding");
    expect(text).toContain("please finish");
    expect(fixture.runtime.tasks[0]).toMatchObject({ status: "done", result: "finished" });
  });
});
