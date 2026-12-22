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
import type { ChatBackgroundMergeEditDelta, ChatBackgroundTask } from "./background-tasks.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

// Real git checkouts and the real background runtime: a lane is applied only when the workspace holds all of its work.
const BASE = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
const shared = (changes: Record<number, string> = {}): string =>
  `${BASE.map((line, index) => changes[index + 1] ?? line).join("\n")}\n`;

let repo: string;
let home: string;
let priorHome: string | undefined;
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
  const memory = new InMemoryMemoryStore();
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "fixture",
    model: provider.id,
    tools: [],
  };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "merge-session", workspaceId: "merge-project" },
    metadata: { chatSessionId: "merge-session", projectId: "merge-project" },
  });
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app: createOmega({ providers: [provider], memory }),
    provider,
    memory,
    tools: [],
    io: { stdout: { write: () => true } },
    isTty: false,
    json: false,
    sessionStore,
    sessionRecord,
    sessionId: "merge-session",
    projectId: "merge-project",
    workspaceRoot,
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    sleep: async () => {},
    subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Prepare a draft." }],
  });
  for (const [index, write] of writers.entries()) {
    const started = await runtime.startBackgroundTaskFromTool({
      agentId: "coder",
      task: `lane ${index + 1}`,
    });
    write((started as { worktree: { path: string } }).worktree.path);
  }
  release();
  await Promise.allSettled(runtime.tasks.map((task) => task.promise));
  return runtime;
}

/** `/merge-task all`: the merge turn writes `files` into the workspace, then its receipts are recorded. */
async function mergeAll(
  runtime: ChatBackgroundRuntime,
  files: Record<string, string>,
  workspaceRoot = repo,
): Promise<readonly string[]> {
  const route = await runtime.prepareMergeTaskBatch!();
  if (!("prompt" in route)) throw new Error("nothing to merge");
  const deltas: ChatBackgroundMergeEditDelta[] = Object.entries(files).map(([file, after]) => {
    const target = path.join(workspaceRoot, file);
    const before = existsSync(target) ? readFileSync(target, "utf8") : null;
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, after);
    return { path: file, before, after };
  });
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
    expectKept(task, await mergeAll(runtime, { "shared.txt": shared({ 2: "first lane" }) }));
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
    expectKept(
      runtime.tasks[0]!,
      await mergeAll(runtime, { "shared.txt": shared({ 2: "first lane" }) }),
    );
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
    const after = shared({ 2: "first" });
    writeFileSync(path.join(repo, "shared.txt"), after);
    await recordChatBackgroundMergeReceipts({
      runtime,
      turn: 1,
      deltas: [{ path: "shared.txt", before: shared(), after }],
      merge: { taskId: task.id, artifactId: task.artifact!.id, editStackStart: 0 },
    });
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
