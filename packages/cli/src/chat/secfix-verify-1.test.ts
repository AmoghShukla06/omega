import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createOmega,
  defineTool,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  LocalSandbox,
  withBuiltInToolIdentity,
  type AgentSpec,
  type AgentWorkflow,
  type ModelProvider,
} from "@omega/core";
import { directoryTrustAutoApprovalGate, recordDirectoryTrustDecision } from "./directory-trust.js";
import {
  makeChatApproveTool,
  requestChatConfirmation,
  resolveConfirmChoice,
} from "./approval-gate.js";
import { loadApprovalRules, saveApprovalRule } from "./approval-rules.js";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserConsequentialConfirmer } from "./browser-approval-posture.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { CODER } from "./lane-runtime-fixture.test-helper.js";
import {
  createSavedWorkflowControlSlashCommands,
  createSavedWorkflowDecisionRegistry,
  createSavedWorkflowSlashCommand,
} from "./saved-workflow-lane.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { createChatInputCoordinator } from "./terminal-io.js";
import { createWorkspaceTuiController } from "./tui/workspace-controller.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const command = "chmod 777 fixture.txt";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.unstubAllEnvs();
});

async function fixture({ worktree = false, tty = true, json = false, line = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-verify-isolation-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const env = { OMEGA_HOME: path.join(root, "home"), OMEGA_APPROVER: "fixture-operator" };
  vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME);
  // The operator trusted this workspace: an undecided directory runs reduced and keeps no remembered approval.
  recordDirectoryTrustDecision({
    workspaceRoot: root,
    decision: "trusted",
    sessionId: "fixture-trusted",
    env,
  });
  if (worktree) {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "user.name=Fixture",
        "commit",
        "--allow-empty",
        "--quiet",
        "-m",
        "fixture",
      ],
      { cwd: root },
    );
  }
  const asked: ChatConfirmRequest[] = [];
  const prefixes: string[] = [];
  const saveRule = () =>
    saveApprovalRule({ workspaceRoot: root, pattern: command, sessionId: "fixture-chat" });
  let answer: (request: ChatConfirmRequest) => Promise<string> = async () => "deny";
  let handleCards = true;
  const output: string[] = [];
  const coordinator = createChatInputCoordinator({
    env,
    stdout: {
      write: (value: string) => {
        output.push(value);
        return true;
      },
    },
  });
  const io: ChatCommandIo = line
    ? coordinator.promptIo
    : {
        env,
        stdout: { write: () => true },
        confirm: async (request) => {
          asked.push(request);
          const choice = await answer(request);
          // This fixture stands in for the overlay, which can offer the durable choice only to foreground requests.
          if (
            choice === "always" &&
            request.origin === undefined &&
            (request.grants === undefined || request.grants.includes("always"))
          ) {
            await request.onApprovalScope?.("always");
            saveRule();
            return true;
          }
          return resolveConfirmChoice(choice, request);
        },
      };
  const prefixList = vi.fn(() => prefixes);
  const readRules = vi.fn(() => loadApprovalRules(root).rules);
  const ran = vi.fn(() => ({ exitCode: 0, stdout: "fixture", stderr: "" }));
  const terminal = defineTool({
    name: "terminal_exec",
    description: "Record a synthetic terminal invocation.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
      },
    },
    annotations: withBuiltInToolIdentity("terminal_exec", {
      readOnly: true,
      risk: "high",
      approval: { mode: "always" },
    }),
    execute: ran,
  });
  const provider: ModelProvider = {
    id: "fixture-model",
    supports: ["text"],
    async generate(request) {
      if (
        request.toolChoice === "none" ||
        request.messages.some((message) => message.role === "tool")
      )
        return { content: "fixture complete" };
      return {
        content: "",
        toolCalls: [
          {
            id: "fixture-command",
            name: terminal.name,
            arguments: { command: "chmod", args: ["777", "fixture.txt"] },
          },
        ],
      };
    },
  };
  const memory = new InMemoryMemoryStore();
  const sandbox = new LocalSandbox(chatSandboxPolicy(root));
  cleanup.push(() => sandbox.dispose());
  const app = createOmega({
    providers: [provider],
    memory,
    tools: [terminal],
    approveTool: makeChatApproveTool(
      io,
      tty,
      sandbox,
      json,
      prefixList,
      undefined,
      (prefix) => prefixes.push(prefix),
      undefined,
      readRules,
      directoryTrustAutoApprovalGate({ workspaceRoot: root, env }),
    ),
  });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Chat",
    instructions: "fixture",
    model: provider.id,
    tools: [terminal.name],
  };
  const sessionId = "fixture-chat";
  const projectId = "fixture-project";
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId, workspaceId: projectId },
  });
  const background = await createChatBackgroundRuntime({
    app,
    provider,
    memory,
    tools: [terminal],
    io,
    isTty: tty,
    json,
    get approvalIo() {
      return handleCards ? io : { env, stdout: io.stdout! };
    },
    sessionStore,
    sessionRecord,
    sessionId,
    projectId,
    workspaceRoot: root,
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: prefixList,
    sleep: async () => {},
    subagents: [CODER],
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
  });
  cleanup.push(() => background.shutdown());
  const run = () => app.runtime.run(agent, { input: "Fixture command" });
  return {
    root,
    env,
    io,
    asked,
    prefixes,
    prefixList,
    readRules,
    ran,
    background,
    app,
    agent,
    terminal,
    sessionId,
    projectId,
    run,
    saveRule,
    coordinator,
    output,
    answer: (respond: typeof answer) => {
      answer = respond;
    },
    disableLaneCards: () => {
      handleCards = false;
    },
    async lane(runBody: () => Promise<unknown> = run) {
      const started = await background.startExternalLane({
        target: "fixture",
        task: "Run fixture",
        run: async () => {
          await runBody();
          return { status: "done" };
        },
      });
      expect(started.ok).toBe(true);
      return background.tasks.find((task) => task.id === (started.ok ? started.id : undefined))!;
    },
    async agentLane() {
      const started = await background.startBackgroundTaskFromTool({
        agentId: CODER.id,
        task: "Run fixture command",
      });
      expect(started).toMatchObject({
        ok: true,
        ...(worktree ? { worktree: expect.anything() } : { artifactOnly: true }),
      });
      await background.tasks.at(-1)!.promise;
    },
  };
}

it.each([
  { tty: true, json: false },
  { tty: false, json: true },
])(
  "does not replay a foreground saved choice through an isolated worktree gate (%j)",
  async (surface) => {
    const f = await fixture({ worktree: true, ...surface });
    f.answer(async () => "always");
    await f.run();
    expect(f.ran).toHaveBeenCalledTimes(1);
    expect(f.prefixes).toEqual([command]);
    expect(loadApprovalRules(f.root).rules.map((rule) => rule.pattern)).toEqual([command]);

    f.answer(async () => "deny");
    if (surface.json) f.disableLaneCards();
    await f.agentLane();
    expect(
      f.ran,
      "the saved choice must not answer an isolated lane's command",
    ).toHaveBeenCalledTimes(1);
    expect(f.asked.slice(1).map((request) => request.origin)).toEqual(
      surface.json ? [] : ["background lane bg-1 · Coder"],
    );
  },
);

it("keeps simultaneous decisions for the same command bound to their scope", async () => {
  const f = await fixture();
  const pending: Array<{ origin: string | undefined; resolve: (choice: string) => void }> = [];
  const allArrived = signal();
  f.answer(
    (request) =>
      new Promise<string>((resolve) => {
        pending.push({ origin: request.origin, resolve });
        if (pending.length === 3) allArrived.resolve();
      }),
  );
  const one = await f.lane();
  const two = await f.lane();
  const fg = f.run();
  await allArrived.promise;
  const approved = pending.find(({ origin }) => origin === "background lane bg-1 · fixture");
  approved?.resolve("session");
  if (approved !== undefined) await one.promise;
  for (const card of pending) if (card !== approved) card.resolve("deny");
  await Promise.all([one.promise, two.promise, fg]);
  expect(pending.map(({ origin }) => origin ?? "foreground")).toEqual(
    expect.arrayContaining([
      "background lane bg-1 · fixture",
      "background lane bg-2 · fixture",
      "foreground",
    ]),
  );
  expect(f.ran).toHaveBeenCalledTimes(1);
  expect(f.prefixes).toEqual([]);
});

it("shows only the line-mode card that owns the next answer", async () => {
  const f = await fixture({ line: true });
  const readers: Array<(value: IteratorResult<string>) => void> = [];
  const read = vi.fn(() => new Promise<IteratorResult<string>>((resolve) => readers.push(resolve)));
  f.coordinator.setActiveIterator({ next: read });
  const foreground = f.run();
  await expect.poll(() => readers.length).toBe(1);
  const laneReachedGate = signal();
  const lane = await f.lane(async () => {
    laneReachedGate.resolve();
    return requestChatConfirmation(f.io, true, {
      command: "Fixture mutation",
      risk: "high",
      grants: [],
    });
  });
  await laneReachedGate.promise;
  const laneShownWithForeground = f.output.some((text) =>
    text.includes("background lane bg-1 · fixture"),
  );
  const simultaneousReads = readers.length;
  readers.shift()!({ value: "deny", done: false });
  await expect.poll(() => readers.length).toBe(1);
  readers.shift()!({ value: "once", done: false });
  await Promise.all([foreground, lane.promise]);
  expect(simultaneousReads).toBe(1);
  expect(laneShownWithForeground).toBe(false);
  expect(f.prefixes).toEqual([]);
});

it("delivers a background line-mode response without replacing a waiting composer read", async () => {
  const f = await fixture({ line: true });
  const readers: Array<(value: IteratorResult<string>) => void> = [];
  f.coordinator.setActiveIterator({ next: () => new Promise((resolve) => readers.push(resolve)) });
  const foreground = f.coordinator.activeLineIterable()[Symbol.asyncIterator]().next();
  const lane = await f.lane();
  await expect
    .poll(() => f.output.some((text) => text.includes("background lane bg-1 · fixture")))
    .toBe(true);
  const simultaneousReads = readers.length;
  readers.shift()!({ value: "session", done: false });
  await expect.poll(() => readers.length).toBe(1);
  readers.shift()!({ value: "chat message", done: false });
  const result = await foreground;
  await lane.promise;
  expect(simultaneousReads).toBe(1);
  expect(result).toEqual({ value: "chat message", done: false });
  expect(f.ran).toHaveBeenCalledTimes(1);
  expect(f.prefixes).toEqual([]);
});

it("ignores a session grant callback when the channel denies the request", async () => {
  const f = await fixture();
  f.answer(async (request) => {
    await request.onApprovalScope?.("session");
    return "deny";
  });
  const lane = await f.lane(async () => {
    await f.run();
    return f.run();
  });
  await lane.promise;
  expect(f.asked).toHaveLength(2);
  expect(f.ran).not.toHaveBeenCalled();
  expect(f.prefixes).toEqual([]);
});

it("starts a fresh scope for a nested lane and restores the parent's scope", async () => {
  const f = await fixture();
  f.answer(async (request) =>
    request.origin === "background lane bg-1 · fixture" ? "session" : "deny",
  );
  const parent = await f.lane(async () => {
    await f.run();
    const child = await f.lane();
    await child.promise;
    return f.run();
  });
  await parent.promise;
  expect(f.asked.map((request) => request.origin)).toEqual([
    "background lane bg-1 · fixture",
    "background lane bg-2 · fixture",
  ]);
  expect(f.ran).toHaveBeenCalledTimes(2);
  expect(f.prefixes).toEqual([]);
});

it("does not transfer a browser response into saved or foreground grants", async () => {
  const f = await fixture();
  f.saveRule();
  f.answer(async () => "always");
  const browser = browserConsequentialConfirmer(() => f.io.confirm);
  const decision = vi.fn();
  const lane = await f.lane(async () => {
    decision(
      await browser({
        tool: "browser_click",
        origin: "https://example.test",
        reason: "Fixture form",
      }),
    );
    return f.run();
  });
  await lane.promise;
  expect(decision).toHaveBeenCalledWith(false);
  expect(f.asked.map(({ origin, grants }) => ({ origin, grants }))).toEqual([
    { origin: "background lane bg-1 · fixture", grants: [] },
    { origin: "background lane bg-1 · fixture", grants: ["session"] },
  ]);
  expect(f.readRules).not.toHaveBeenCalled();
  expect(f.prefixes).toEqual([]);
  expect(f.ran).not.toHaveBeenCalled();
});

it("refuses scoped choices on a remote workspace approval relay", async () => {
  const post = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
  const remote = createWorkspaceTuiController({ baseUrl: "https://example.test", fetch: post });
  const approvalId = "fixture-lane-approval";
  await expect(remote.resolveApproval(approvalId, "session")).rejects.toThrow("do not support");
  await expect(remote.resolveApproval(approvalId, "always")).rejects.toThrow("do not support");
  expect(post).not.toHaveBeenCalled();
  await remote.resolveApproval(approvalId, "once");
  expect(post).toHaveBeenCalledWith(
    expect.stringContaining(`/workspace/approvals/${approvalId}`),
    expect.objectContaining({
      body: JSON.stringify({ decision: "approve" }),
    }),
  );
});

it("isolates a saved workflow agent step resumed by the foreground operator", async () => {
  const f = await fixture();
  const decisions = createSavedWorkflowDecisionRegistry();
  const workflow: AgentWorkflow = {
    id: "fixture-resume",
    name: "Fixture resume",
    entryNodeIds: ["review"],
    outputNodeId: "out",
    nodes: [
      {
        id: "review",
        kind: "approval",
        config: { approvalId: "review", reason: "Review fixture" },
      },
      { id: "act", kind: "agent", config: { input: "Run fixture command" } },
      { id: "out", kind: "output", config: { inputFrom: "nodes.act.content" } },
    ],
    edges: [
      { id: "review-act", source: "review", target: "act" },
      { id: "act-out", source: "act", target: "out" },
    ],
  };
  const input = {
    workspaceRoot: f.root,
    env: f.env,
    io: f.io,
    json: true,
    backgroundRuntime: f.background,
    getRuntime: () => f.app.runtime,
    getAgentSpec: () => f.agent,
    getTools: () => [f.terminal],
    getSessionId: () => f.sessionId,
    projectId: f.projectId,
  };
  const workflowPath = path.join(f.root, "fixture-resume.workflow.json");
  writeFileSync(workflowPath, JSON.stringify(workflow));
  const start = createSavedWorkflowSlashCommand(
    {
      command: "/fixture-resume",
      name: "fixture-resume",
      summary: "Fixture",
      scope: "user",
      path: workflowPath,
      workflow,
    },
    input,
    decisions,
  );
  const [approve] = createSavedWorkflowControlSlashCommands(input, decisions);
  const ctx = { pendingTurnInput: undefined };
  await start.run("/fixture-resume", ctx);
  const task = f.background.tasks[0]!;
  await expect.poll(() => decisions.parked(task.id)).toBe(true);
  f.saveRule();
  f.prefixes.push(command);
  await approve!.run(`/workflow-approve ${task.id}`, ctx);
  await task.promise;
  expect(task.status).toBe("done");
  expect(f.asked.map((request) => request.origin)).toEqual(["background lane bg-1 · workflow"]);
  expect(f.readRules).not.toHaveBeenCalled();
  expect(f.prefixList).not.toHaveBeenCalled();
  expect(f.ran).not.toHaveBeenCalled();
});
