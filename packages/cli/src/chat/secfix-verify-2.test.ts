import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOmega, FileWorkflowRunStore, type AgentSpec } from "@omega/core";
import { expect, it, vi } from "vitest";
import { settleApprovedFileEdit } from "./approval-file-edit-pin.js";
import { makeChatApproveTool, resolveConfirmChoice } from "./approval-gate.js";
import type { ApprovalRule } from "./approval-rules.js";
import { fixtureSandbox, producerInput } from "./approval-sanitize-test-support.js";
import { laneApprovalChannel } from "./background-runtime.js";
import { browserConsequentialConfirmer } from "./browser-approval-posture.js";
import { createChatBufferedLineQueueController, lineSource } from "./input-source.js";
import { askingAsLane, type LaneApprovalScope } from "./lane-approval-origin.js";
import {
  createLaneFixture,
  readFixtureTool,
  ScriptedProvider,
} from "./lane-runtime-fixture.test-helper.js";
import {
  createSavedWorkflowControlSlashCommands,
  createSavedWorkflowDecisionRegistry,
  createSavedWorkflowSlashCommand,
  savedWorkflowLaneSpec,
} from "./saved-workflow-lane.js";
import { createChatInputCoordinator } from "./terminal-io.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const laneOrigin = "background lane bg-1 · Researcher";
const invalidChoiceNotice = "Denied: no valid choice entered. The action did not run.\n";

function laneScope(io: ChatCommandIo): LaneApprovalScope {
  return {
    io,
    isTty: true,
    confirm: (confirm) =>
      laneApprovalChannel({ confirm }, laneOrigin, { executionId: "bg-1", name: "Researcher" }).io
        .confirm!,
    commandPrefixes: new Set(),
    orchestration: { approved: false },
    grants: new WeakSet(),
  };
}

it("keeps foreground rule and session matches active while a lane overlay is pending", async () => {
  const shared = producerInput("TERMEXEC", "shared.txt");
  const saved = producerInput("TERMEXEC", "saved.txt");
  const prefixes: string[] = [];
  const rule: ApprovalRule = {
    id: 42,
    kind: "exact-command",
    pattern: "chmod 777 saved.txt",
    createdAt: "2026-01-01T00:00:00Z",
    sessionId: "fixture",
    prevHash: "fixture",
    hash: "fixture",
  };
  let resolveLane: (answer: boolean) => void = () => {};
  const laneAnswer = new Promise<boolean>((resolve) => {
    resolveLane = resolve;
  });
  const confirm = vi.fn(async (request: ChatConfirmRequest) =>
    request.origin === undefined ? resolveConfirmChoice("session", request) : laneAnswer,
  );
  const io: ChatCommandIo = { confirm };
  const scope = laneScope(io);
  const gate = makeChatApproveTool(
    io,
    true,
    fixtureSandbox(shared),
    false,
    () => prefixes,
    undefined,
    (prefix) => prefixes.push(prefix),
    undefined,
    () => [rule],
    () => true,
  );
  const pending = askingAsLane(scope, () => gate(shared.request));
  try {
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0]?.[0].origin).toBe(laneOrigin);
    await expect(gate(shared.request)).resolves.toMatchObject({ approved: true });
    await expect(gate(shared.request)).resolves.toMatchObject({
      reason: expect.stringContaining("Session approval matched"),
    });
    await expect(gate(saved.request)).resolves.toMatchObject({
      reason: expect.stringContaining("Saved approval rule #42 matched"),
    });
    expect(confirm.mock.calls.map(([request]) => request.origin)).toEqual([laneOrigin, undefined]);
    expect(prefixes).toEqual(["chmod 777 shared.txt"]);
    expect(scope.commandPrefixes.size).toBe(0);
  } finally {
    resolveLane(false);
    await expect(pending).resolves.toMatchObject({ approved: false });
  }
});

it("writes the same foreground line card for deny, once, and session without consuming input on a session match", async () => {
  const fixture = producerInput("TERMEXEC", "fixture.txt");
  const answers = ["", "once", "session"];
  const readControlLine = vi.fn(async () => answers.shift() ?? "");
  const prefixes: string[] = [];
  const chunks: string[] = [];
  const io: ChatCommandIo = {
    color: false,
    readControlLine,
    stdout: {
      write(chunk) {
        chunks.push(String(chunk));
        return true;
      },
    },
  };
  const gate = makeChatApproveTool(
    io,
    true,
    fixtureSandbox(fixture),
    false,
    () => prefixes,
    undefined,
    (prefix) => prefixes.push(prefix),
    undefined,
    undefined,
    () => true,
  );
  const frames: string[] = [];
  for (const allowed of [false, true, true]) {
    await expect(gate(fixture.request)).resolves.toMatchObject({ approved: allowed });
    frames.push(chunks.splice(0).join(""));
  }
  expect(frames[0]).toContain("  | command: chmod 777 fixture.txt\n");
  expect(frames[0]).toContain("  Choice: [o] once / [s] session / [d] deny (default: deny) >\n");
  expect(frames[0]).toContain("  | from   : foreground\n");
  expect(frames).toEqual([frames[1] + invalidChoiceNotice, frames[1], frames[1]]);
  await expect(gate(fixture.request)).resolves.toMatchObject({
    reason: expect.stringContaining("Session approval matched"),
  });
  expect(readControlLine).toHaveBeenCalledTimes(3);
  expect(chunks).toEqual([]);
});

it("keeps the foreground write diff and default deny, and records only the approved edit", async () => {
  const fixture = producerInput("WRITEADDED", "replacement text");
  const answers = ["", "once", "yes"];
  const readControlLine = vi.fn(async () => answers.shift() ?? "");
  const recordEdit = vi.fn();
  const chunks: string[] = [];
  const io: ChatCommandIo = {
    color: false,
    readControlLine,
    stdout: {
      write(chunk) {
        chunks.push(String(chunk));
        return true;
      },
    },
  };
  const gate = makeChatApproveTool(io, true, fixtureSandbox(fixture), false, () => [], recordEdit);
  const cards: string[] = [];
  for (const approved of [false, false, true]) {
    await expect(gate(fixture.request)).resolves.toMatchObject({ approved });
    cards.push(chunks.splice(0).join(""));
  }
  expect(cards).toEqual([cards[2] + invalidChoiceNotice, cards[2] + invalidChoiceNotice, cards[2]]);
  expect(cards[0]).toContain("┌ edit · fixture.txt · -1 +1");
  expect(cards[0]).toContain("│ - before");
  expect(cards[0]).toContain("│ + replacement text");
  expect(cards[0]).toContain("└ apply this edit? [y]es · [N]o");
  expect(cards[0]).toContain("from · foreground");
  expect(cards[0]).not.toContain("Choice:");
  expect(readControlLine).toHaveBeenCalledTimes(3);
  // The /undo entry is recorded once the approved write landed (approval-file-edit-pin.ts), not at approval.
  expect(recordEdit).not.toHaveBeenCalled();
  fixture.current = "replacement text\n";
  await settleApprovedFileEdit(fixture.request.callId, true);
  expect(recordEdit.mock.calls).toEqual([["fixture.txt", "before\n", "replacement text\n", fixture.request.callId]]);
});

it("does not consume a buffered foreground turn as a write confirmation", async () => {
  const fixture = producerInput("WRITEADDED", "replacement text");
  const queue = createChatBufferedLineQueueController(["yes"]);
  const io: ChatCommandIo = {
    color: false,
    stdin: (async function* () {
      yield "no";
      yield "next message";
    })(),
    stdout: { write: () => true },
  };
  const coordinator = createChatInputCoordinator(io);
  coordinator.setActiveIterator(
    lineSource(io, undefined, {
      multiline: false,
      bufferedLineQueue: queue,
      deferBufferedLines: true,
    })[Symbol.asyncIterator](),
    queue.dequeue,
  );
  const gate = makeChatApproveTool(
    coordinator.promptIo,
    true,
    fixtureSandbox(fixture),
    false,
    () => [],
  );
  await expect(gate(fixture.request)).resolves.toMatchObject({ approved: false });
  const composer = coordinator.activeLineIterable()[Symbol.asyncIterator]();
  await expect(composer.next()).resolves.toEqual({ value: "yes", done: false });
  await expect(composer.next()).resolves.toEqual({ value: "next message", done: false });
});

it("keeps the foreground browser card and answer independent of a pending lane browser confirmation", async () => {
  let finishLane: (answer: boolean) => void = () => {};
  const laneAnswer = new Promise<boolean>((resolve) => {
    finishLane = resolve;
  });
  const confirm = vi.fn(
    async (request: ChatConfirmRequest) => request.origin === undefined || laneAnswer,
  );
  const confirmAction = browserConsequentialConfirmer(() => confirm);
  const action = {
    tool: "browser_click",
    reason: "submit fixture form",
    origin: "https://fixture.invalid",
  };
  const card: ChatConfirmRequest = {
    command: "browser_click on https://fixture.invalid: submit fixture form",
    risk: "high",
    factor: "browser_consequential",
    grants: [],
  };
  const pending = askingAsLane(laneScope({ confirm }), () => confirmAction(action));
  try {
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    await expect(confirmAction(action)).resolves.toBe(true);
    expect(confirm.mock.calls).toEqual([[{ ...card, origin: laneOrigin }], [card]]);
  } finally {
    finishLane(false);
    await expect(pending).resolves.toBe(false);
  }
});

it.each([true, false])(
  "reparks a saved workflow and settles after a second approval decision (%s)",
  async (approved) => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-verify-2-"));
    const provider = new ScriptedProvider([]);
    const { runtime, stdout } = await createLaneFixture({
      provider,
      workspaceRoot: root,
      json: true,
    });
    try {
      const app = createOmega({ providers: [provider] });
      const decisions = createSavedWorkflowDecisionRegistry();
      const input = {
        workspaceRoot: root,
        env: { OMEGA_HOME: root, OMEGA_APPROVER: "fixture" },
        json: true,
        io: {
          stdout: {
            write(chunk: string) {
              stdout.push(chunk);
              return true;
            },
          },
        },
        getRuntime: () => app.runtime,
        getAgentSpec: () => ({
          id: "omega-chat",
          name: "Omega Chat",
          instructions: "Fixture",
          model: provider.id,
          tools: [],
        }),
        getTools: () => [],
        getSessionId: () => "lane-session",
        projectId: "lane-project",
        backgroundRuntime: runtime,
      };
      const context = { pendingTurnInput: undefined };
      const descriptor = {
        command: "/fixture",
        name: "fixture",
        summary: "Fixture",
        scope: "user",
        path: path.join(root, "fixture.workflow.json"),
        workflow: {
          id: "fixture",
          name: "Fixture",
          entryNodeIds: ["review"],
          outputNodeId: "finish",
          nodes: [
            {
              id: "review",
              kind: "approval",
              config: { approvalId: "review", reason: "Review fixture?" },
            },
            {
              id: "confirm",
              kind: "approval",
              config: { approvalId: "confirm", reason: "Confirm fixture?" },
            },
            { id: "finish", kind: "output", config: { input: "Fixture completed" } },
          ],
          edges: [
            { id: "review-confirm", source: "review", target: "confirm" },
            { id: "confirm-finish", source: "confirm", target: "finish" },
          ],
        },
      } as const;
      await writeFile(descriptor.path, JSON.stringify(descriptor.workflow));
      const start = createSavedWorkflowSlashCommand(descriptor, input, decisions);
      const [approve] = createSavedWorkflowControlSlashCommands(input, decisions);
      await start.run("/fixture", context);
      const task = runtime.tasks[0]!;
      async function answer(approvalId: string, choice: string) {
        await vi.waitFor(() => {
          expect(decisions.parked(task.id)).toBe(true);
          expect(task.workflowRun?.approvals).toEqual([expect.objectContaining({ approvalId })]);
        });
        await approve!.run(
          `/workflow-approve ${task.id} --approval ${approvalId} ${choice}`,
          context,
        );
        const receipt = stdout.filter((chunk) => chunk.startsWith('{"workflowApprove":')).at(-1);
        expect(receipt).toBeDefined();
        return JSON.parse(receipt!);
      }
      expect(await answer("review", "--reason reviewed")).toMatchObject({
        workflowApprove: { ok: true, approved: true },
      });
      const reason = approved ? "confirmed" : "hold";
      expect(
        await answer("confirm", `${approved ? "" : "--reject "}--reason ${reason}`),
      ).toMatchObject({ workflowApprove: { ok: true, approved } });
      await task.promise;
      const record = await new FileWorkflowRunStore(task.workflowRun!.storePath).get(
        task.workflowRun!.runId!,
      );
      const phase = approved ? "succeeded" : "failed";
      expect(record).toMatchObject({
        status: phase,
        input: {
          metadata: {
            workflowApprovals: {
              review: { approved: true, reason: "reviewed" },
              confirm: { approved, reason },
            },
          },
        },
      });
      expect(task).toMatchObject({ status: approved ? "done" : "failed", workflowRun: { phase } });
      if (!approved) {
        expect(task.error).toBe("step confirm failed");
        expect(record?.run.steps).toContainEqual(
          expect.objectContaining({ nodeId: "confirm", status: "failed" }),
        );
      }
      expect(provider.requests).toHaveLength(0);
    } finally {
      await runtime.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("retains the saved workflow agent's existing tool selection while filtering foreground controls", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-verify-2-tools-"));
  const offered: string[][] = [];
  const provider = new ScriptedProvider([
    (request) => {
      offered.push(request.tools.map((tool) => tool.name));
      return { content: "Fixture read" };
    },
  ]);
  const read = readFixtureTool();
  const tools = [
    read,
    { ...read, name: "other_fixture" },
    { ...read, name: "start_background_task" },
  ];
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "Fixture",
    model: provider.id,
  };
  Object.defineProperty(agent, "tools", { value: [read.name], enumerable: false });
  const app = createOmega({ providers: [provider], tools });
  const { runtime } = await createLaneFixture({ provider, workspaceRoot: root, tools });
  try {
    const spec = savedWorkflowLaneSpec(
      {
        command: "/fixture",
        name: "fixture",
        summary: "Fixture",
        scope: "user",
        path: path.join(root, "fixture.workflow.json"),
        workflow: {
          id: "fixture",
          name: "Fixture",
          entryNodeIds: ["read"],
          outputNodeId: "read",
          nodes: [
            { id: "read", kind: "agent", config: { agentId: agent.id, input: "Inspect fixture" } },
          ],
          edges: [],
        },
      },
      "",
      {
        workspaceRoot: root,
        env: { OMEGA_HOME: root },
        io: {},
        json: true,
        getAgentSpec: () => agent,
        getRuntime: () => app.runtime,
        getTools: () => tools,
        getSessionId: () => "lane-session",
        projectId: "lane-project",
        backgroundRuntime: runtime,
      },
      createSavedWorkflowDecisionRegistry(),
    );
    expect(await runtime.startExternalLane(spec)).toEqual({ ok: true, id: "bg-1" });
    await runtime.tasks[0]!.promise;
    expect(runtime.tasks[0]?.status).toBe("done");
    expect(offered).toEqual([[read.name]]);
  } finally {
    await runtime.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
