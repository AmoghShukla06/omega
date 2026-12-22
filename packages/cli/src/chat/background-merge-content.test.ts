import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { recordChatBackgroundMergeReceipts } from "./background-merge-receipt.js";
import { createChatBackgroundRuntime, type ChatBackgroundRuntime } from "./background-runtime.js";
import {
  buildMergeBackgroundArtifactPrompt,
  formatBackgroundArtifact,
  formatBackgroundTasks,
  type ChatBackgroundMergeEditDelta,
  type ChatBackgroundTask,
} from "./background-tasks.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { continueTaskTreeDispatch } from "./task-tree-continuation/continue.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import { driveTaskTree } from "./task-tree-drive/run.js";
import { dependencyBlocker, taskTreeEvidenceForRoot } from "./task-tree-society/evidence.js";
import { inspectTaskTreeStatus } from "./task-tree-status-tool.js";
import type { ChatTaskPlanNode } from "./task-tree-tool.js";

// Real git checkouts and the real background runtime: a lane is applied only when the workspace holds all of its work.
const BASE = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
const shared = (changes: Record<number, string> = {}): string =>
  `${BASE.map((line, index) => changes[index + 1] ?? line).join("\n")}\n`;

let repo: string;
let home: string;
let priorHome: string | undefined;
let sessionStore: InMemoryDurableRunStore;
let sessionRunId: string;
const ROOT_TASK = "Write two files and check them.";
const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=Omega Test",
      "-c",
      "user.email=omega-test@example.invalid",
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
const read = (root: string, file: string): string => readFileSync(path.join(root, file), "utf8");

beforeEach(() => {
  priorHome = process.env.OMEGA_HOME;
  home = mkdtempSync(path.join(tmpdir(), "omega-merge-content-home-"));
  process.env.OMEGA_HOME = home;
  repo = mkdtempSync(path.join(tmpdir(), "omega-merge-content-"));
  git(repo, "init", "-q");
  mkdirSync(path.join(repo, "app"));
  writeFileSync(path.join(repo, "shared.txt"), shared());
  writeFileSync(path.join(repo, "app", "local.txt"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "fixture");
});

afterEach(() => {
  for (const line of git(repo, "worktree", "list", "--porcelain").split("\n")) {
    if (line.startsWith("worktree ") && line.includes("omega-chat-worktrees"))
      rmSync(line.slice(9), { recursive: true, force: true });
  }
  if (priorHome === undefined) delete process.env.OMEGA_HOME;
  else process.env.OMEGA_HOME = priorHome;
  for (const dir of [repo, home]) rmSync(dir, { recursive: true, force: true });
});

/** Runs one coder lane per writer in the real runtime; each writer edits its lane's checkout while the lane runs. */
async function lanes(
  writers: readonly ((checkout: string) => void)[],
  workspaceRoot = repo,
  node?: ChatTaskPlanNode,
): Promise<ChatBackgroundRuntime> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider: ModelProvider = {
    id: "fixture-provider",
    supports: ["text"],
    generate: async (): Promise<ModelResponse> => {
      await gate;
      return { content: "Prepared for review." };
    },
  };
  sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "fixture",
    model: provider.id,
    tools: [],
  };
  sessionRunId = (
    await sessionStore.create({
      agent,
      input: { input: "", sessionId: "merge-session", workspaceId: "merge-project" },
      metadata: { chatSessionId: "merge-session", projectId: "merge-project" },
    })
  ).id;
  const runtime = await openRuntime(provider, workspaceRoot);
  for (const [index, write] of writers.entries()) {
    const started = await runtime.startBackgroundTaskFromTool({
      agentId: "coder",
      task: `lane ${index + 1}`,
      ...(node !== undefined ? { origin: originForTaskPlanNode(ROOT_TASK, node) } : {}),
    });
    write((started as { worktree: { path: string } }).worktree.path);
  }
  release();
  await Promise.allSettled(runtime.tasks.map((task) => task.promise));
  return runtime;
}

/** The runtime over the session as it is saved now: what a resumed chat starts with. */
async function openRuntime(
  provider: ModelProvider,
  workspaceRoot = repo,
): Promise<ChatBackgroundRuntime> {
  const memory = new InMemoryMemoryStore();
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "fixture",
    model: provider.id,
    tools: [],
  };
  return await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app: createOmega({ providers: [provider], memory }),
    provider,
    memory,
    tools: [],
    io: { stdout: { write: () => true } },
    isTty: false,
    json: false,
    sessionStore,
    sessionRecord: (await sessionStore.get(sessionRunId))!,
    sessionId: "merge-session",
    projectId: "merge-project",
    workspaceRoot,
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    sleep: async () => {},
    subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Prepare a draft." }],
  });
}

/** What a merge turn's file tools do: write each file, and record what was there before. */
function writeFiles(
  files: Record<string, string>,
  workspaceRoot: string,
): ChatBackgroundMergeEditDelta[] {
  return Object.entries(files).map(([file, after]) => {
    const target = path.join(workspaceRoot, file);
    const before = existsSync(target) ? readFileSync(target, "utf8") : null;
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, after);
    return { path: file, before, after };
  });
}

/** `/merge-task <id>`: the merge turn writes `files` into the workspace, then its receipt is recorded. */
async function mergeOne(
  runtime: ChatBackgroundRuntime,
  task: ChatBackgroundTask,
  files: Record<string, string>,
  turn = 1,
  workspaceRoot = repo,
): Promise<readonly string[]> {
  const deltas = writeFiles(files, workspaceRoot);
  const { notices } = await recordChatBackgroundMergeReceipts({
    runtime,
    turn,
    deltas,
    merge: { taskId: task.id, artifactId: task.artifact!.id, editStackStart: 0 },
  });
  return notices;
}

/** `/merge-task all`: the merge turn writes `files` into the workspace, then its receipts are recorded. */
async function mergeAll(
  runtime: ChatBackgroundRuntime,
  files: Record<string, string>,
  workspaceRoot = repo,
): Promise<readonly string[]> {
  const route = await runtime.prepareMergeTaskBatch!();
  if (!("prompt" in route)) throw new Error("nothing to merge");
  const deltas = writeFiles(files, workspaceRoot);
  const recorded = await recordChatBackgroundMergeReceipts({
    runtime,
    turn: 1,
    deltas,
    merge: {
      taskId: route.taskId,
      artifactId: route.artifactId,
      ...(route.merges !== undefined ? { merges: route.merges } : {}),
      editStackStart: 0,
    },
  });
  return (recorded as unknown as { notices?: readonly string[] }).notices ?? [];
}

const receiptOf = (task: ChatBackgroundTask) => task.artifact?.mergeReceipts?.at(-1);
const branches = (): string => git(repo, "branch", "--list", "omega/chat/*");

function expectKept(task: ChatBackgroundTask, notices: readonly string[]): void {
  expect(receiptOf(task)).toBeUndefined();
  expect(task.worktree).toBeDefined();
  expect(existsSync(task.worktree!.path)).toBe(true);
  expect(branches()).toContain(task.worktree!.branch);
  expect(notices.join("\n")).toContain(`kept ${task.id}`);
}

function expectReleased(
  task: ChatBackgroundTask,
  checkout: string,
  paths: readonly string[],
): void {
  expect(receiptOf(task)).toMatchObject({ status: "applied" });
  expect(receiptOf(task)!.edits.map((edit) => edit.path)).toEqual(paths);
  expect(task.worktree).toBeUndefined();
  expect(existsSync(checkout)).toBe(false);
}

describe("/merge-task all credits a lane only for work the workspace holds", () => {
  it("keeps the second of two lanes that share a file when only the first was applied", async () => {
    const runtime = await lanes([
      (checkout) => writeFileSync(path.join(checkout, "shared.txt"), shared({ 2: "first lane" })),
      (checkout) => writeFileSync(path.join(checkout, "shared.txt"), shared({ 18: "second lane" })),
    ]);
    const [first, second] = runtime.tasks as [ChatBackgroundTask, ChatBackgroundTask];
    const checkout = first.worktree!.path;
    const notices = await mergeAll(runtime, { "shared.txt": shared({ 2: "first lane" }) });
    expectKept(second, notices);
    expect(read(second.worktree!.path, "shared.txt")).toBe(shared({ 18: "second lane" }));
    expectReleased(first, checkout, ["shared.txt"]);
  });

  it("releases both lanes that share a file when the workspace holds both changes", async () => {
    const runtime = await lanes([
      (checkout) => writeFileSync(path.join(checkout, "shared.txt"), shared({ 2: "first lane" })),
      (checkout) => writeFileSync(path.join(checkout, "shared.txt"), shared({ 18: "second lane" })),
    ]);
    const [first, second] = runtime.tasks as [ChatBackgroundTask, ChatBackgroundTask];
    const checkouts = [first.worktree!.path, second.worktree!.path] as const;
    expect(
      await mergeAll(runtime, { "shared.txt": shared({ 2: "first lane", 18: "second lane" }) }),
    ).not.toContainEqual(expect.stringContaining("kept"));
    expectReleased(first, checkouts[0], ["shared.txt"]);
    expectReleased(second, checkouts[1], ["shared.txt"]);
  });

  it("keeps a lane that recorded no paths because it committed its work, until that work is in the workspace", async () => {
    const runtime = await lanes([
      (checkout) => writeFileSync(path.join(checkout, "shared.txt"), shared({ 2: "first lane" })),
      (checkout) => {
        writeFileSync(path.join(checkout, "committed.txt"), "committed in the lane\n");
        git(checkout, "add", "-A");
        git(checkout, "commit", "-qm", "lane work");
      },
    ]);
    const [, committed] = runtime.tasks as [ChatBackgroundTask, ChatBackgroundTask];
    const checkout = committed.worktree!.path;
    expectKept(committed, await mergeAll(runtime, { "shared.txt": shared({ 2: "first lane" }) }));
    await mergeAll(runtime, { "committed.txt": "committed in the lane\n" });
    expectReleased(committed, checkout, ["committed.txt"]);
  });

  it("keeps a lane of which only some files were applied", async () => {
    const runtime = await lanes([
      (checkout) => {
        writeFileSync(path.join(checkout, "shared.txt"), shared({ 2: "first lane" }));
        mkdirSync(path.join(checkout, "notes"));
        writeFileSync(path.join(checkout, "notes", "new.md"), "new file\n");
      },
    ]);
    const task = runtime.tasks[0]!;
    const checkout = task.worktree!.path;
    const notices = await mergeAll(runtime, { "shared.txt": shared({ 2: "first lane" }) });
    expect(receiptOf(task)).toMatchObject({
      status: "applied_in_part",
      edits: [{ path: "shared.txt" }],
      leftover: ["notes/new.md"],
    });
    expect(notices.join("\n")).toContain("applied in part · 1 file edit · left: notes/new.md");
    expect(notices.join("\n")).toContain(`kept ${task.id}`);
    expect(read(checkout, "notes/new.md")).toBe("new file\n");
    await mergeAll(runtime, { "notes/new.md": "new file\n" });
    expectReleased(task, checkout, ["notes/new.md"]);
  });

  it("keeps every lane when the merge was interrupted before its edits", async () => {
    const runtime = await lanes([
      (checkout) => {
        writeFileSync(path.join(checkout, "committed.txt"), "committed in the lane\n");
        git(checkout, "add", "-A");
        git(checkout, "commit", "-qm", "lane work");
      },
      (checkout) => writeFileSync(path.join(checkout, "shared.txt"), shared({ 18: "second lane" })),
    ]);
    const notices = await mergeAll(runtime, {});
    for (const task of runtime.tasks) expectKept(task, notices);
  });

  it("keeps a lane whose deleted file is still in the workspace", async () => {
    const runtime = await lanes([
      (checkout) => {
        writeFileSync(path.join(checkout, "shared.txt"), shared({ 2: "first lane" }));
        rmSync(path.join(checkout, "app", "local.txt"));
      },
    ]);
    const task = runtime.tasks[0]!;
    const notices = await mergeAll(runtime, { "shared.txt": shared({ 2: "first lane" }) });
    expect(receiptOf(task)).toMatchObject({
      status: "applied_in_part",
      leftover: ["app/local.txt"],
    });
    expect(notices.join("\n")).toContain(`kept ${task.id}`);
    expect(existsSync(task.worktree!.path)).toBe(true);
  });

  it("from a subfolder, keeps a lane with work outside it and releases one whose work is all there", async () => {
    const app = path.join(repo, "app");
    const runtime = await lanes(
      [
        (checkout) => writeFileSync(path.join(checkout, "app", "local.txt"), "changed\n"),
        (checkout) =>
          writeFileSync(path.join(checkout, "shared.txt"), shared({ 18: "second lane" })),
      ],
      app,
    );
    const [inside, outside] = runtime.tasks as [ChatBackgroundTask, ChatBackgroundTask];
    const checkout = inside.worktree!.path;
    const notices = await mergeAll(runtime, { "local.txt": "changed\n" }, app);
    expectReleased(inside, checkout, ["local.txt"]);
    expectKept(outside, notices);
  });

  it("a single merge that applied part of the lane keeps its checkout too", async () => {
    const runtime = await lanes([
      (checkout) =>
        writeFileSync(path.join(checkout, "shared.txt"), shared({ 2: "first", 18: "second" })),
    ]);
    const task = runtime.tasks[0]!;
    await mergeOne(runtime, task, { "shared.txt": shared({ 2: "first" }) });
    expect(receiptOf(task)).toMatchObject({ status: "applied_in_part", leftover: ["shared.txt"] });
    expect(existsSync(task.worktree?.path ?? "")).toBe(true);
    expect(read(task.worktree!.path, "shared.txt")).toBe(shared({ 2: "first", 18: "second" }));
  });

  it("the chat says which lane it kept", async () => {
    // Lane 1 changes line 2 and lane 2 changes line 18; the merge turn writes lane 1's version only.
    const contentFor = (text: string): string =>
      text.includes("Task: bottom") ? shared({ 18: "second lane" }) : shared({ 2: "first lane" });
    const provider: ModelProvider = {
      id: "fixture-lanes",
      supports: ["text"],
      generate: async (request: ModelRequest): Promise<ModelResponse> => {
        const last = request.messages.at(-1);
        return last?.role === "user"
          ? {
              content: "",
              toolCalls: [
                {
                  id: "write-1",
                  name: "file_write",
                  arguments: {
                    path: "shared.txt",
                    content: contentFor(JSON.stringify(last.content)),
                  },
                },
              ],
            }
          : { content: "done" };
      },
    };
    let out = "";
    const script = async function* (): AsyncIterable<string> {
      yield* [
        "/background coder top",
        "/background coder bottom",
        "/task bg-1",
        "/task bg-2",
        "/merge-task all",
        "/exit",
      ];
    };
    await chatCommand(["--model", "fixture-lanes", "--session", "merge-shared-file"], {
      stdout: {
        write: (value: string) => {
          out += value;
          return true;
        },
      },
      isTty: false,
      provider,
      workspace: repo,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: script(),
      confirm: async (request) => request.factor === "file_edit",
    });
    expect(read(repo, "shared.txt")).toBe(shared({ 2: "first lane" }));
    expect(branches().trim().split("\n").filter(Boolean)).toHaveLength(1);
    expect(branches()).toContain("bg-2");
    expect(out).toContain("merge receipt: merge-bg-1");
    expect(out).toContain("kept bg-2");
    expect(out).toContain("/merge-task bg-2");
  });
});

describe("a merge that applied part of a lane is not a merged lane", () => {
  const planNode = (
    id: string,
    lane: ChatTaskPlanNode["lane"],
    dependsOn: readonly string[],
  ): ChatTaskPlanNode => ({
    id,
    title: id,
    objective: `Do ${id}.`,
    role: "coder",
    lane,
    dependsOn,
    successCriteria: ["it is done"],
    expectedEvidence: ["the files"],
  });
  const draft = planNode("draft", "coder", []);
  const check = planNode("check", "coder", ["draft"]);
  const join = planNode("join", "society", ["draft"]);
  const dispatch = { task: ROOT_TASK, nodes: [draft, check, join] };
  const provider: ModelProvider = {
    id: "fixture-provider",
    supports: ["text"],
    generate: async (): Promise<ModelResponse> => ({ content: "Prepared for review." }),
  };
  const writeTwo = (checkout: string): void => {
    writeFileSync(path.join(checkout, "one.md"), "one\n");
    writeFileSync(path.join(checkout, "two words.md"), "two\n");
  };

  const continueTree = async (runtime: ChatBackgroundRuntime) =>
    await continueTaskTreeDispatch({
      request: {
        dispatch,
        waitMs: 0,
        limits: { maxLaunches: 4, allowedAgents: new Set(["coder", "researcher"]) },
      },
      tasks: runtime.tasks,
      start: (spec) => runtime.startBackgroundTaskFromTool(spec),
    });
  const drive = async (runtime: ChatBackgroundRuntime) =>
    await driveTaskTree({
      request: {
        continuation: {
          dispatch,
          waitMs: 0,
          limits: { maxLaunches: 4, allowedAgents: new Set(["coder", "researcher"]) },
        },
        maxSteps: 3,
        route: "auto",
      },
      tasks: runtime.tasks,
      getTasks: () => runtime.tasks,
      start: (spec) => runtime.startBackgroundTaskFromTool(spec),
      runElastic: async () => {
        throw new Error("no society member may run");
      },
      delegate: async () => {
        throw new Error("no society may run");
      },
    });

  /** Every way a node after `draft` could start is closed, and the tree says what to do. */
  async function expectDependentsHeld(runtime: ChatBackgroundRuntime): Promise<void> {
    const lanesBefore = runtime.tasks.length;
    const evidence = taskTreeEvidenceForRoot(runtime.tasks, ROOT_TASK);
    for (const node of [check, join]) {
      expect(dependencyBlocker(node, evidence)).toBe("waiting_on_dependencies");
    }
    expect(
      await runtime.startBackgroundTaskFromTool({
        agentId: "coder",
        task: "check",
        origin: originForTaskPlanNode(ROOT_TASK, check),
      }),
    ).toMatchObject({ ok: false, reason: "dependency_applied_in_part:bg-1" });
    expect(await continueTree(runtime)).toMatchObject({
      started: [],
      deferred: [
        { id: "check", reason: "waiting_on_dependencies" },
        { id: "join", reason: "waiting_on_dependencies" },
      ],
    });
    const status = inspectTaskTreeStatus({ dispatch, tasks: runtime.tasks });
    expect(status.counts).toMatchObject({ done: 0, mergePending: 1, waiting: 2 });
    expect(status.mergePendingNodes).toMatchObject([
      {
        id: "draft",
        reason: "merge_applied_in_part",
        mergeReviewed: false,
        mergeReceiptStatus: "applied_in_part",
        mergeCommand: "/merge-task bg-1",
      },
    ]);
    expect(await drive(runtime)).toMatchObject({ stopReason: "merge_pending" });
    expect(runtime.tasks).toHaveLength(lanesBefore);
  }

  it("names what was left, holds the dependents, also in a resumed chat, and lets them start once the rest is merged", async () => {
    const first = await lanes([writeTwo], repo, draft);
    const checkout = first.tasks[0]!.worktree!.path;
    const notices = await mergeOne(first, first.tasks[0]!, { "one.md": "one\n" });
    expect(notices[0]).toBe(
      "merge receipt: merge-bg-1-1 · applied in part · 1 file edit · left: two words.md",
    );
    expect(notices[1]).toContain("kept bg-1");
    await expectDependentsHeld(first);

    const resumed = await openRuntime(provider);
    const task = resumed.tasks[0]!;
    expect(receiptOf(task)).toMatchObject({
      status: "applied_in_part",
      leftover: ["two words.md"],
    });
    expect(formatBackgroundArtifact(task, false)).toContain(
      "merge-bg-1-1 · turn 1 · applied in part · one.md (-0 +2) · left: two words.md",
    );
    expect(formatBackgroundTasks([task], false)).toContain(
      "merge   : applied in part · left: two words.md (/merge-task bg-1)",
    );
    expect(buildMergeBackgroundArtifactPrompt(task.artifact!)).toContain(
      "Still to apply: two words.md",
    );
    await expectDependentsHeld(resumed);

    // A second merge that changes nothing leaves the lane where it was: not merged.
    await mergeOne(resumed, task, {}, 2);
    expect(receiptOf(task)).toMatchObject({
      id: "merge-bg-1-2",
      status: "applied_in_part",
      leftover: ["two words.md"],
      edits: [],
    });
    await expectDependentsHeld(resumed);

    const done = await mergeOne(resumed, task, { "two words.md": "two\n" }, 3);
    expect(done).toEqual(["merge receipt: merge-bg-1-3 · applied · 1 file edit"]);
    expect(existsSync(checkout)).toBe(false);
    expect(formatBackgroundTasks([task], false)).not.toContain("applied in part");
    expect(buildMergeBackgroundArtifactPrompt(task.artifact!)).not.toContain("Still to apply");
    expect(inspectTaskTreeStatus({ dispatch, tasks: resumed.tasks }).counts).toMatchObject({
      done: 1,
      ready: 2,
    });
    expect(await continueTree(resumed)).toMatchObject({ started: [{ nodeId: "check" }] });
    const lane = resumed.tasks.at(-1)!;
    expect(lane.origin?.node.id).toBe("check");
    expect(read(lane.worktree?.path ?? repo, "two words.md")).toBe("two\n");
    await lane.promise;
  });

  it("counts the lane as merged when the rest reached the workspace another way", async () => {
    const runtime = await lanes([writeTwo], repo, draft);
    const task = runtime.tasks[0]!;
    await mergeOne(runtime, task, { "one.md": "one\n" });
    writeFileSync(path.join(repo, "two words.md"), "two\n");
    await mergeOne(runtime, task, {}, 2);
    expect(receiptOf(task)).toMatchObject({ status: "applied", edits: [] });
    expect(await continueTree(runtime)).toMatchObject({ started: [{ nodeId: "check" }] });
    await runtime.tasks.at(-1)!.promise;
  });

  it("/merge-task all holds the dependents of a lane it applied in part", async () => {
    const runtime = await lanes([writeTwo], repo, draft);
    await mergeAll(runtime, { "one.md": "one\n" });
    await expectDependentsHeld(runtime);
    await mergeAll(runtime, { "two words.md": "two\n" });
    expect(receiptOf(runtime.tasks[0]!)).toMatchObject({ status: "applied" });
    expect(await continueTree(runtime)).toMatchObject({ started: [{ nodeId: "check" }] });
    await runtime.tasks.at(-1)!.promise;
  });

  it("a conflict the merge turn resolved is applied; one it did not touch is left", async () => {
    const runtime = await lanes(
      [
        (checkout) => {
          writeFileSync(path.join(checkout, "shared.txt"), shared({ 2: "lane" }));
          writeFileSync(path.join(checkout, "app", "local.txt"), "lane\n");
        },
      ],
      repo,
      draft,
    );
    const task = runtime.tasks[0]!;
    writeFileSync(path.join(repo, "shared.txt"), shared({ 2: "mine" }));
    writeFileSync(path.join(repo, "app", "local.txt"), "mine\n");
    await mergeOne(runtime, task, { "shared.txt": shared({ 2: "mine and lane" }) });
    expect(receiptOf(task)).toMatchObject({
      status: "applied_in_part",
      leftover: ["app/local.txt"],
    });
    await expectDependentsHeld(runtime);
    await mergeOne(runtime, task, { "app/local.txt": "mine and lane\n" }, 2);
    expect(receiptOf(task)).toMatchObject({ status: "applied" });
    // Its own version of the files is not in the workspace, so the checkout stays for a look.
    expect(existsSync(task.worktree!.path)).toBe(true);
    expect(await continueTree(runtime)).toMatchObject({ started: [{ nodeId: "check" }] });
    await runtime.tasks.at(-1)!.promise;
  });

  it("does not ask a lane for the files of the lane it started from", async () => {
    const runtime = await lanes(
      [(checkout) => writeFileSync(path.join(checkout, "app", "local.txt"), "draft\n")],
      repo,
      draft,
    );
    const started = await runtime.startBackgroundTaskFromTool({
      agentId: "coder",
      task: "check",
      origin: originForTaskPlanNode(ROOT_TASK, check),
    });
    const checkout = (started as { worktree: { path: string } }).worktree.path;
    expect(read(checkout, "app/local.txt")).toBe("draft\n");
    writeFileSync(path.join(checkout, "checked.md"), "checked\n");
    writeFileSync(path.join(checkout, "more.md"), "more\n");
    const [first, second] = runtime.tasks as [ChatBackgroundTask, ChatBackgroundTask];
    await second.promise;
    // The draft's file conflicts with the user's own change and is merged another way.
    writeFileSync(path.join(repo, "app", "local.txt"), "mine\n");
    await mergeOne(runtime, first, { "app/local.txt": "mine and draft\n" });
    expect(receiptOf(first)).toMatchObject({ status: "applied" });
    await mergeOne(runtime, second, { "checked.md": "checked\n" }, 2);
    expect(receiptOf(second)).toMatchObject({
      status: "applied_in_part",
      leftover: ["more.md"],
    });
    await mergeOne(runtime, second, { "more.md": "more\n" }, 3);
    expect(receiptOf(second)).toMatchObject({ status: "applied" });
  });

  it("names a file outside a subfolder workspace, and finishes once the repository holds it", async () => {
    const app = path.join(repo, "app");
    const runtime = await lanes(
      [
        (checkout) => {
          writeFileSync(path.join(checkout, "app", "local.txt"), "changed\n");
          writeFileSync(path.join(checkout, "shared.txt"), shared({ 18: "lane" }));
        },
      ],
      app,
      draft,
    );
    const task = runtime.tasks[0]!;
    await mergeOne(runtime, task, { "local.txt": "changed\n" }, 1, app);
    expect(receiptOf(task)).toMatchObject({
      status: "applied_in_part",
      leftover: ["../shared.txt"],
    });
    writeFileSync(path.join(repo, "shared.txt"), shared({ 18: "lane" }));
    await mergeOne(runtime, task, {}, 2, app);
    expect(receiptOf(task)).toMatchObject({ status: "applied" });
  });

  it("goes by the lane's recorded files when its checkout is gone", async () => {
    const runtime = await lanes([writeTwo], repo, draft);
    const task = runtime.tasks[0]!;
    rmSync(task.worktree!.path, { recursive: true, force: true });
    await mergeOne(runtime, task, { "one.md": "one\n" });
    expect(receiptOf(task)).toMatchObject({
      status: "applied_in_part",
      leftover: ["two words.md"],
    });
    await expectDependentsHeld(runtime);
    await mergeOne(runtime, task, { "two words.md": "two\n" }, 2);
    expect(receiptOf(task)).toMatchObject({ status: "applied" });
    expect(await continueTree(runtime)).toMatchObject({ started: [{ nodeId: "check" }] });
    await runtime.tasks.at(-1)!.promise;
  });

  it("a receipt saved as applied before this change still counts as merged", async () => {
    const runtime = await lanes([writeTwo], repo, draft);
    const task = runtime.tasks[0]!;
    await mergeOne(runtime, task, { "one.md": "one\n" });
    const { leftover: _leftover, ...saved } = receiptOf(task)! as unknown as Record<
      string,
      unknown
    >;
    task.artifact = {
      ...task.artifact!,
      mergeReceipts: [{ ...saved, status: "applied" }],
    } as unknown as NonNullable<typeof task.artifact>;
    expect(inspectTaskTreeStatus({ dispatch, tasks: runtime.tasks }).counts).toMatchObject({
      done: 1,
      ready: 2,
    });
    expect(await continueTree(runtime)).toMatchObject({ started: [{ nodeId: "check" }] });
    await runtime.tasks.at(-1)!.promise;
  });
});
