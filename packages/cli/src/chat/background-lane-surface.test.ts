import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createBackgroundLaneSlashCommands,
  createFollowLineBuffer,
  type BackgroundLaneSlashContext,
} from "./background-lane-surface.js";
import {
  BACKGROUND_LANE_PROTOCOL,
  formatBackgroundCancelUnavailable,
  formatBackgroundCancelled,
  formatBackgroundResumeUnavailable,
  formatBackgroundTasks,
  type ChatBackgroundTask,
  type ChatTeamProtocol,
} from "./background-tasks.js";
import { wrapReceiptLine } from "./tui/receipt-layout.js";
import { buildWorkflowCockpitSummary } from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { CHAT_SUBAGENTS, type ChatSubAgentDescriptor } from "./subagents.js";

const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";

function capture(): {
  readonly stdout: { write(value: string): boolean };
  readonly text: () => string;
} {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      },
    },
    text: () => buffer.join(""),
  };
}

function jsonLines(output: string): Array<Record<string, unknown>> {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function commandErrors(output: string): Array<Record<string, unknown>> {
  return jsonLines(output)
    .map((line) => line.commandError)
    .filter(
      (value): value is Record<string, unknown> =>
        value !== null && typeof value === "object" && !Array.isArray(value),
    );
}

function doneTask(): ChatBackgroundTask {
  const createdAt = "2026-06-19T00:00:00.000Z";
  return {
    id: "bg-1",
    target: "coder",
    task: "fix parser",
    status: "done",
    startedAt: createdAt,
    carriedTurns: 2,
    promise: Promise.resolve(),
    completedAt: createdAt,
    result: "patched parser",
    artifact: {
      id: "art-bg-1",
      taskId: "bg-1",
      agent: "coder",
      scope: "all",
      task: "fix parser",
      result: "patched parser",
      createdAt,
      carriedTurns: 2,
      mergeReceipts: [],
    },
  };
}

function createHarness(
  globalJson = false,
  lastWorkflowReceipt?: ChatWorkflowTurnReceipt,
  subagents?: readonly ChatSubAgentDescriptor[],
): {
  readonly ctx: BackgroundLaneSlashContext;
  readonly out: ReturnType<typeof capture>;
  readonly calls: {
    readonly starts: Array<{ readonly args: string; readonly json: boolean }>;
    readonly waits: number[];
    lists: number;
    readonly resumes: Array<{ readonly id: string; readonly json: boolean }>;
    readonly cancels: Array<{ readonly id: string; readonly json: boolean }>;
    readonly routes: string[];
  };
  readonly run: (line: string) => Promise<void>;
} {
  const out = capture();
  const ctx: BackgroundLaneSlashContext = { pendingTurnInput: undefined };
  const calls = {
    starts: [] as Array<{ readonly args: string; readonly json: boolean }>,
    waits: [] as number[],
    lists: 0,
    resumes: [] as Array<{ readonly id: string; readonly json: boolean }>,
    cancels: [] as Array<{ readonly id: string; readonly json: boolean }>,
    routes: [] as string[],
  };
  const tasks = [doneTask()];
  const commands = createBackgroundLaneSlashCommands<BackgroundLaneSlashContext>({
    io: { stdout: out.stdout },
    json: globalJson,
    getBackgroundTasks: () => {
      calls.lists += 1;
      return tasks;
    },
    waitForRunningBackgroundTasks: async (maxMs) => {
      calls.waits.push(maxMs);
    },
    startBackgroundTask: async (args, json) => {
      calls.starts.push({ args, json });
    },
    // GATE-CT-003 — both return their receipt; the surface writes it. The stub returns the real
    // not-found receipt so the composed dispatch is exercised end to end, not just the call.
    resumeBackgroundTask: async (id, json) => {
      calls.resumes.push({ id, json });
      return formatBackgroundResumeUnavailable(id, undefined, json);
    },
    cancelBackgroundTask: async (id, json) => {
      calls.cancels.push({ id, json });
      return formatBackgroundCancelUnavailable(id, undefined, json);
    },
    routeMergeTask: (id) => {
      calls.routes.push(id);
      return {
        taskId: "bg-1",
        artifactId: "art-bg-1",
        prompt: "merge background artifact",
      };
    },
    ...(lastWorkflowReceipt !== undefined
      ? { getLastWorkflowReceipt: () => lastWorkflowReceipt }
      : {}),
    ...(subagents !== undefined ? { subagents } : {}),
  });
  return {
    ctx,
    out,
    calls,
    run: async (line: string) => {
      const token = line.trim().split(/\s+/, 1)[0] ?? "";
      const command = commands.find(
        (candidate) => candidate.name === token || candidate.aliases?.includes(token),
      );
      if (command === undefined) {
        throw new Error(`No command for ${line}`);
      }
      await command.run(line, ctx);
    },
  };
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "background lane integration work",
      signalCount: 3,
      signals: ["background", "society", "task distribution"],
      suggestedTool: "run_task_tree",
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-background",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /tasks --json before claiming background lane integration."],
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        laneMix: {
          nodeCount: 4,
          lanes: ["researcher", "coder", "direct", "society"],
          researcherLaneCount: 1,
          coderLaneCount: 1,
          societyLaneCount: 1,
          directLaneCount: 1,
          backgroundLaneCount: 2,
          fullOrganismLaneMix: true,
        },
      },
    },
  };
}

describe("background lane slash surface", () => {
  it("routes Claude-style /bg and /bashes aliases without losing argument boundaries", async () => {
    const h = createHarness();

    await h.run("/bg coder fix --json output --json");
    await h.run("/bashes --json");

    expect(h.calls.starts).toEqual([{ args: "coder fix --json output", json: true }]);
    expect(h.calls.waits).toEqual([100]);
    const receipts = jsonLines(h.out.text());
    expect(receipts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tasks: expect.arrayContaining([expect.objectContaining({ id: "bg-1", status: "done" })]),
          team: expect.objectContaining({
            tasks: expect.arrayContaining([
              expect.objectContaining({ id: "bg-1", status: "done", artifactId: "art-bg-1" }),
            ]),
          }),
        }),
      ]),
    );
  });

  it("threads latest workflow receipt into /tasks status", async () => {
    const json = createHarness(false, workflowReceipt());
    await json.run("/tasks --json");

    const parsed = jsonLines(json.out.text())[0] as {
      workflow: {
        summary: string;
        blocker?: string;
        inspect: string;
        control: string;
        last: { available: boolean; summary: readonly string[] };
      };
    };
    expect(parsed.workflow).toMatchObject({
      summary:
        "needs setup: next action Inspect /tasks --json before claiming background lane integration.",
      blocker:
        "needs setup: next action Inspect /tasks --json before claiming background lane integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true },
    });
    expect(parsed.workflow.last.summary).toEqual(
      expect.arrayContaining([
        "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /tasks --json before claiming background lane integration.",
        "lanes: background 2; society 1; direct 1; nodes 4; full mix yes",
      ]),
    );

    const human = createHarness(false, workflowReceipt());
    await human.run("/tasks");
    expect(human.out.text()).toContain(
      "workflow: needs setup: next action Inspect /tasks --json before claiming background lane integration.",
    );
    expect(human.out.text()).toContain("inspect=/route last --json");
  });

  // GATE-CT-005 — the row the gate verifier read off an 80-column screen. This asserts the SCREEN,
  // not the string: the receipt is wrapped by the same `wrapReceiptLine` the TUI paints with, and
  // the cockpit row's continuation must hang under its value column. Before the label was added the
  // continuation fell back to the row's own indent, so `--json | control=…` read as a new row.
  it("hangs the /tasks cockpit continuation under the value column at 80 columns", () => {
    // The row's own recipe: `/tasks` in a fresh session, so the empty state is what is on screen.
    const text = formatBackgroundTasks([], false, {
      workflow: buildWorkflowCockpitSummary(workflowReceipt()),
    });
    const cockpit = text.split("\n").find((line) => line.includes("workflow:"));
    expect(cockpit).toBeDefined();

    const physical = wrapReceiptLine(cockpit!, 80);
    expect(physical.length).toBeGreaterThan(1);
    // `  workflow: ` — 2 of indent, 8 of label, 2 for the colon and its space.
    const valueColumn = 12;
    for (const continuation of physical.slice(1)) {
      expect(continuation.length - continuation.trimStart().length).toBe(valueColumn);
    }
    // No continuation may open with a bare clause separator, which would also read as a new row.
    expect(physical.slice(1).every((line) => !/^\s*[|·]/u.test(line))).toBe(true);
    // The empty state itself is unchanged and still its own row at the receipt indent.
    expect(text).toContain(
      "  No background tasks in this session. Start one with /background <task>.",
    );
  });

  it("preserves literal --json inside /background task text while treating trailing --json as receipt control", async () => {
    const h = createHarness();

    await h.run("/background coder fix --json output --json");

    expect(h.calls.starts).toEqual([{ args: "coder fix --json output", json: true }]);
    expect(h.calls.waits).toEqual([]);
    expect(h.calls.lists).toBe(0);
    expect(h.out.text()).toBe("");
  });

  it("reads a workspace agent in the roster as an agent: no task is a missing task, a task starts its lane", async () => {
    const reviewer: ChatSubAgentDescriptor = {
      id: "reviewer",
      name: "Reviewer",
      instructions: "Review.",
      scope: "read-only",
      source: "workspace",
    };
    const h = createHarness(false, undefined, [...CHAT_SUBAGENTS, reviewer]);

    await h.run("/background reviewer --json");
    expect(commandErrors(h.out.text())[0]).toEqual(
      expect.objectContaining({
        reason: "missing-arguments",
        detail: "missing background task",
        validAgentIds: ["researcher", "coder", "reviewer"],
      }),
    );
    expect(h.calls.starts).toEqual([]);

    await h.run("/background reviewer check the diff");
    expect(h.calls.starts).toEqual([{ args: "reviewer check the diff", json: false }]);
  });

  it("rejects /background missing tasks with typed errors before starting a lane", async () => {
    for (const line of ["/background --json", "/background coder --json"] as const) {
      const h = createHarness();

      await h.run(line);

      expect(commandErrors(h.out.text())[0]).toEqual(
        expect.objectContaining({
          protocol: COMMAND_ERROR_PROTOCOL,
          input: line,
          token: "/background",
          reason: "missing-arguments",
          detail: "missing background task",
          validAgentIds: ["researcher", "coder"],
          safeNextCommands: ["/agents --json", "/society --json", "/tasks --json"],
          next: expect.objectContaining({
            safeCommands: ["/agents --json", "/society --json", "/tasks --json"],
          }),
        }),
      );
      expect(h.calls.starts).toEqual([]);
      expect(h.calls.waits).toEqual([]);
      expect(h.calls.lists).toBe(0);
    }

    const globalJson = createHarness(true);
    await globalJson.run("/background");
    expect(commandErrors(globalJson.out.text())[0]).toEqual(
      expect.objectContaining({
        input: "/background",
        token: "/background",
        reason: "missing-arguments",
        detail: "missing background task",
        validAgentIds: ["researcher", "coder"],
        safeNextCommands: ["/agents --json", "/society --json", "/tasks --json"],
      }),
    );

    const human = createHarness();
    await human.run("/background coder");
    expect(human.out.text()).toContain("Command not run: /background missing required arguments.");
    expect(human.out.text()).toContain("Valid agents: researcher | coder");
    expect(human.out.text()).toContain(
      "Safe next: /agents --json | /society --json | /tasks --json",
    );
    expect(human.out.text()).toContain("Search: /help background");
  });

  it("rejects /tasks extra arguments with a typed command error before waiting or listing", async () => {
    const h = createHarness();
    const line = "/tasks extra --json";

    await h.run(line);

    expect(commandErrors(h.out.text())[0]).toEqual(
      expect.objectContaining({
        protocol: COMMAND_ERROR_PROTOCOL,
        input: line,
        token: "/tasks",
        safeNextCommands: ["/tasks --json"],
        next: expect.objectContaining({
          safeCommands: ["/tasks --json"],
        }),
      }),
    );
    expect(h.calls.waits).toEqual([]);
    expect(h.calls.lists).toBe(0);
    expect(h.out.text()).not.toContain('"tasks"');
  });

  it("rejects malformed task commands with typed errors before downstream side effects", async () => {
    for (const { line, token } of [
      { line: "/task bg-1 extra --json", token: "/task" },
      { line: "/resume-task bg-1 extra --json", token: "/resume-task" },
      { line: "/cancel-task bg-1 extra --json", token: "/cancel-task" },
      { line: "/merge-task bg-1 extra --json", token: "/merge-task" },
    ]) {
      const h = createHarness();

      await h.run(line);

      expect(commandErrors(h.out.text())[0]).toEqual(
        expect.objectContaining({
          protocol: COMMAND_ERROR_PROTOCOL,
          input: line,
          token,
        }),
      );
      expect(h.calls.waits).toEqual([]);
      expect(h.calls.lists).toBe(0);
      expect(h.calls.resumes).toEqual([]);
      expect(h.calls.cancels).toEqual([]);
      expect(h.calls.routes).toEqual([]);
      expect(h.ctx.pendingTurnInput).toBeUndefined();
    }
  });

  it("rejects missing task ids with typed errors before downstream side effects", async () => {
    for (const { line, token, valid } of [
      {
        line: "/task --json",
        token: "/task",
        valid: [
          "/task <id>",
          "/task <id> --json",
          "/task <id> --follow",
          "/task <id> shell",
          "/task <id> open",
        ],
      },
      {
        line: "/resume-task --json",
        token: "/resume-task",
        valid: ["/resume-task <id>", "/resume-task <id> --json"],
      },
      {
        line: "/cancel-task --json",
        token: "/cancel-task",
        valid: ["/cancel-task <id>", "/cancel-task <id> --json"],
      },
      {
        line: "/merge-task --json",
        token: "/merge-task",
        valid: ["/merge-task <id>", "/merge-task <id> --json"],
      },
    ]) {
      const h = createHarness();

      await h.run(line);

      expect(commandErrors(h.out.text())[0]).toEqual(
        expect.objectContaining({
          protocol: COMMAND_ERROR_PROTOCOL,
          input: line,
          token,
          reason: "missing-arguments",
          args: "--json",
          detail: "missing background task id",
          valid,
          safeNextCommands: ["/tasks --json"],
          next: expect.objectContaining({
            safeCommands: ["/tasks --json"],
          }),
        }),
      );
      expect(h.calls.waits).toEqual([]);
      expect(h.calls.lists).toBe(0);
      expect(h.calls.resumes).toEqual([]);
      expect(h.calls.cancels).toEqual([]);
      expect(h.calls.routes).toEqual([]);
      expect(h.ctx.pendingTurnInput).toBeUndefined();
    }
  });

  it.each(["/task bg-1 --follow shell", "/task bg-1 open --follow", "/task bg-1 delete"])(
    "refuses %s: one action at a time",
    async (line) => {
      const h = createHarness();
      await h.run(line);
      expect(h.out.text()).toContain("/task received unexpected arguments");
      expect(h.calls.waits).toEqual([]);
    },
  );

  it("keeps the valid /task id --json inspection path wired through the existing formatter", async () => {
    const h = createHarness();

    await h.run("/task bg-1 --json");

    expect(commandErrors(h.out.text())).toEqual([]);
    expect(h.calls.waits).toEqual([1000]);
    expect(h.calls.lists).toBe(1);
    expect(jsonLines(h.out.text())[0]?.task).toEqual(
      expect.objectContaining({
        protocol: BACKGROUND_LANE_PROTOCOL,
        ok: true,
        id: "bg-1",
        artifact: expect.objectContaining({ id: "art-bg-1" }),
      }),
    );
  });

  it("opens a lane worktree in a shell or editor without losing the exact path", async () => {
    const out = capture();
    const ctx: BackgroundLaneSlashContext = { pendingTurnInput: undefined };
    const task = {
      ...doneTask(),
      worktree: {
        path: "/tmp/lane with spaces",
        branch: "omega/bg-1",
        baseRef: "HEAD",
        createdAt: "2026-06-19T00:00:00.000Z",
      },
    } satisfies ChatBackgroundTask;
    const actions: Array<{
      readonly id: string;
      readonly action: "shell" | "open";
      readonly path: string;
    }> = [];
    const commands = createBackgroundLaneSlashCommands<BackgroundLaneSlashContext>({
      io: { stdout: out.stdout },
      json: false,
      getBackgroundTasks: () => [task],
      waitForRunningBackgroundTasks: async () => undefined,
      startBackgroundTask: async () => undefined,
      resumeBackgroundTask: async () => "",
      cancelBackgroundTask: async () => "",
      routeMergeTask: () => ({ taskId: task.id, artifactId: task.artifact!.id, prompt: "merge" }),
      openWorktree: async (selected, action) => {
        actions.push({ id: selected.id, action, path: selected.worktree!.path });
        return {
          ok: true,
          action,
          path: selected.worktree!.path,
          launcher: action === "shell" ? "tmux new-window" : "code --wait",
        };
      },
    });

    await commands.find((command) => command.name === "/task")!.run("/task bg-1 shell --json", ctx);
    await commands.find((command) => command.name === "/task")!.run("/task bg-1 open", ctx);

    expect(actions).toEqual([
      { id: "bg-1", action: "shell", path: "/tmp/lane with spaces" },
      { id: "bg-1", action: "open", path: "/tmp/lane with spaces" },
    ]);
    expect(jsonLines(out.text())[0]?.task).toEqual({
      protocol: BACKGROUND_LANE_PROTOCOL,
      ok: true,
      id: "bg-1",
      action: "shell",
      path: "/tmp/lane with spaces",
      launcher: "tmux new-window",
    });
    expect(out.text()).toContain("Opened open for bg-1 in /tmp/lane with spaces.");
  });

  it("refuses worktree actions after a lane has been released", async () => {
    const h = createHarness();

    await h.run("/task bg-1 shell --json");

    expect(jsonLines(h.out.text())[0]?.task).toEqual({
      protocol: BACKGROUND_LANE_PROTOCOL,
      ok: false,
      id: "bg-1",
      action: "shell",
      reason: "worktree_released",
    });
  });

  it("routes mergeable artifacts through the governed main turn with a versioned JSON receipt", async () => {
    const h = createHarness();

    await h.run("/merge-task bg-1 --json");

    expect(h.calls.waits).toEqual([1000]);
    expect(h.calls.routes).toEqual(["bg-1"]);
    expect(h.ctx.pendingTurnInput).toBe("merge background artifact");
    expect(jsonLines(h.out.text())[0]?.mergeTask).toEqual({
      protocol: BACKGROUND_LANE_PROTOCOL,
      ok: true,
      artifactId: "art-bg-1",
      taskId: "bg-1",
      mode: "main_governed_turn",
    });
  });

  it("routes /cancel-task and /stop-task ids without waiting, listing, or model turns", async () => {
    const h = createHarness();

    await h.run("/cancel-task bg-1 --json");
    await h.run("/stop-task bg-2 --json");

    expect(h.calls.cancels).toEqual([
      { id: "bg-1", json: true },
      { id: "bg-2", json: true },
    ]);
    expect(h.calls.waits).toEqual([]);
    expect(h.calls.lists).toBe(0);
    expect(h.calls.resumes).toEqual([]);
    expect(h.calls.routes).toEqual([]);
    expect(h.ctx.pendingTurnInput).toBeUndefined();
  });

  // GATE-CT-003 / QA-0281 — the defect the gate verifier saw on screen. `/cancel-task` and
  // `/resume-task` delegated to the background runtime, which wrote the receipt to ITS io. In the
  // TUI that is the raw process stream, not the capture buffer the slash dispatch reads, so a
  // registered command that ran and had a precise answer rendered as
  // "ran and produced no output. [TUI-COMMAND-002]". The receipt now belongs to the command: the
  // runtime returns it and this surface writes it to the io the command was dispatched with.
  it("writes the cancel and resume receipts to the command io, never to the runtime's own stream", async () => {
    for (const line of ["/cancel-task bogus-id-999", "/resume-task bogus-id-999"]) {
      const h = createHarness();
      await h.run(line);
      expect(h.out.text(), `${line} must print its own result`).toContain(
        "No background task found for bogus-id-999.",
      );
      expect(h.out.text()).not.toBe("");
    }
  });

  it("keeps the receipt machine-readable under --json", async () => {
    const h = createHarness();
    await h.run("/cancel-task bogus-id-999 --json");
    expect(jsonLines(h.out.text())[0]).toMatchObject({
      cancelTask: {
        protocol: BACKGROUND_LANE_PROTOCOL,
        ok: false,
        id: "bogus-id-999",
        reason: "not_found",
      },
    });
  });

  it("formats cancellation as a no-turn, non-mergeable JSON receipt", () => {
    const task: ChatBackgroundTask = {
      id: "bg-9",
      target: "researcher",
      task: "inspect release notes",
      status: "cancelled",
      startedAt: "2026-06-19T00:00:00.000Z",
      carriedTurns: 1,
      promise: Promise.resolve(),
      completedAt: "2026-06-19T00:00:01.000Z",
      error: "cancelled by operator",
    };

    expect(JSON.parse(formatBackgroundCancelled(task, "running", true))).toEqual({
      cancelTask: expect.objectContaining({
        protocol: BACKGROUND_LANE_PROTOCOL,
        ok: true,
        id: "bg-9",
        previousStatus: "running",
        status: "cancelled",
        // W1-10 — cancel now aborts the lane's in-flight runtime.run; this call passes no
        // outcome, so the receipt honestly reports nothing was in flight for THIS cancel.
        runtimeAbortSupported: true,
        abortedInFlight: false,
        worktreeReleased: false,
        safety: {
          modelTurn: false,
          mergeableArtifact: false,
          noShell: true,
          noNetwork: true,
        },
        next: ["/tasks --json", "/task bg-9 --json"],
      }),
    });
  });

  it.each(["researcher", "coder"])(
    "preserves ordinary failed/stale %s resume and offers merge only for a completed artifact",
    (target) => {
      const { artifact: _artifact, ...withoutArtifact } = doneTask();
      const tasks: ChatBackgroundTask[] = [
        { ...withoutArtifact, id: "failed", target, status: "failed" },
        { ...withoutArtifact, id: "stale", target, status: "stale" },
        { ...doneTask(), id: "running", target, status: "running" },
        { ...doneTask(), id: "cancelled", target, status: "cancelled" },
        { ...withoutArtifact, id: "missing", target },
        { ...doneTask(), id: "ready", target, artifactOnly: true },
      ];
      const parsed = JSON.parse(formatBackgroundTasks(tasks, true)) as { team: ChatTeamProtocol };
      const commands = (id: string) => parsed.team.tasks.find((task) => task.id === id)!.commands;
      expect(commands("failed")).toEqual({
        inspect: "/task failed",
        resume: "/resume-task failed",
      });
      expect(commands("stale")).toEqual({
        inspect: "/task stale",
        resume: "/resume-task stale",
        cancel: "/cancel-task stale",
      });
      for (const id of ["failed", "stale", "running", "cancelled", "missing"])
        expect(commands(id)).not.toHaveProperty("merge");
      expect(commands("ready")).toEqual({ inspect: "/task ready", merge: "/merge-task ready" });
    },
  );

  it("includes aggregate counts and cancel commands in /tasks JSON", () => {
    const tasks: ChatBackgroundTask[] = [
      {
        id: "bg-1",
        target: "coder",
        task: "inspect release proof",
        status: "running",
        startedAt: "2026-06-19T00:00:00.000Z",
        carriedTurns: 1,
        promise: Promise.resolve(),
      },
      {
        id: "bg-2",
        target: "researcher",
        task: "old branch",
        status: "stale",
        startedAt: "2026-06-19T00:00:00.000Z",
        carriedTurns: 1,
        promise: Promise.resolve(),
      },
      {
        id: "bg-3",
        target: "coder",
        task: "stopped lane",
        status: "cancelled",
        startedAt: "2026-06-19T00:00:00.000Z",
        completedAt: "2026-06-19T00:01:00.000Z",
        carriedTurns: 1,
        promise: Promise.resolve(),
        error: "cancelled by operator",
      },
    ];

    const parsed = JSON.parse(formatBackgroundTasks(tasks, true)) as {
      counts: { total: number; running: number; stale: number; cancelled: number };
      team: { tasks: Array<{ id: string; commands: { cancel?: string; resume?: string } }> };
    };

    expect(parsed.counts).toMatchObject({ total: 3, running: 1, stale: 1, cancelled: 1 });
    expect(parsed.team.tasks.find((task) => task.id === "bg-1")?.commands.cancel).toBe(
      "/cancel-task bg-1",
    );
    expect(parsed.team.tasks.find((task) => task.id === "bg-2")?.commands).toMatchObject({
      cancel: "/cancel-task bg-2",
      resume: "/resume-task bg-2",
    });
    expect(parsed.team.tasks.find((task) => task.id === "bg-3")?.commands.cancel).toBeUndefined();
  });
});

// Lead ruling 255: /merge-task from a subfolder of the repository. Its merge turn's file tools write only inside the
// subfolder, so a change the lane made outside it cannot land; the command says so and names the redo from the root.
describe("/merge-task from a subfolder workspace", () => {
  const git = (cwd: string, args: readonly string[]) =>
    execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const repoWithSub = (): { readonly repo: string; readonly root: string } => {
    const repo = mkdtempSync(path.join(tmpdir(), "omega-merge-sub-"));
    git(repo, ["init", "-q"]);
    mkdirSync(path.join(repo, "sub"));
    writeFileSync(path.join(repo, "sub", "keep.md"), "keep\n");
    git(repo, ["add", "."]);
    git(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    return { repo, root: git(repo, ["rev-parse", "--show-toplevel"]).trim() };
  };
  const laneWith = (status: string): ChatBackgroundTask => {
    const task = doneTask();
    return {
      ...task,
      task: "Write NOTES.md at the top",
      artifact: {
        ...task.artifact!,
        worktree: { path: "/w", branch: "b", baseRef: "abc", createdAt: "x", status },
      },
    };
  };
  const mergeFrom = async (
    workspaceRoot: string,
    lane: ChatBackgroundTask,
    line = "/merge-task bg-1",
  ) => {
    const out = capture();
    const ctx: BackgroundLaneSlashContext = { pendingTurnInput: undefined };
    const commands = createBackgroundLaneSlashCommands<BackgroundLaneSlashContext>({
      io: { stdout: out.stdout },
      json: false,
      workspaceRoot,
      getBackgroundTasks: () => [lane],
      waitForRunningBackgroundTasks: async () => undefined,
      startBackgroundTask: async () => undefined,
      resumeBackgroundTask: async () => "",
      cancelBackgroundTask: async () => "",
      routeMergeTask: () => ({
        taskId: "bg-1",
        artifactId: "art-bg-1",
        prompt: "merge background artifact",
      }),
    });
    await commands.find((command) => command.name === "/merge-task")!.run(line, ctx);
    return { text: out.text(), prompt: ctx.pendingTurnInput };
  };
  const ROUTING =
    "\n  Routing art-bg-1 from bg-1 through the main governed turn. Existing approval/diff gates still apply.\n";

  it("a lane that changed a file outside the subfolder: the outside line and the redo from the printed repository root", async () => {
    const { repo, root } = repoWithSub();
    try {
      const merged = await mergeFrom(
        path.join(repo, "sub"),
        laneWith("?? NOTES.md\n M sub/keep.md"),
      );
      expect(merged.text).toBe(
        `${ROUTING}    outside   bg-1 changed 1 file outside this workspace, which this merge turn's file tools cannot write (NOTES.md; paths from the repository root ${JSON.stringify(root)})\n    continue  cd ${root} && omega chat, then in that chat /code Write NOTES.md at the top\n`,
      );
      expect(merged.prompt).toBe(
        `merge background artifact\n\nWorkspace: this chat's workspace is the folder sub/ of the repository at ${root}. The paths above are from the repository root: a path under sub/ is that path without sub/ here.\nOutside this workspace, so this turn cannot write them (leave them and say so): NOTES.md`,
      );
      const json = await mergeFrom(
        path.join(repo, "sub"),
        laneWith("?? NOTES.md"),
        "/merge-task bg-1 --json",
      );
      expect(jsonLines(json.text)[0]?.mergeTask).toEqual({
        protocol: BACKGROUND_LANE_PROTOCOL,
        ok: true,
        artifactId: "art-bg-1",
        taskId: "bg-1",
        mode: "main_governed_turn",
        outsideWorkspace: {
          repositoryRoot: root,
          paths: ["NOTES.md"],
          continueCommand: `cd ${root} && omega chat, then in that chat /code Write NOTES.md at the top`,
        },
      });
      // Every change inside the subfolder: nothing extra is printed; the merge turn is told how the paths read here.
      const inside = await mergeFrom(path.join(repo, "sub"), laneWith("?? sub/NOTES.md"));
      expect(inside.text).toBe(ROUTING);
      expect(inside.prompt).toContain("a path under sub/ is that path without sub/ here.");
      expect(inside.prompt).not.toContain("Outside this workspace");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("control: from the repository root /merge-task prints and routes exactly as before", async () => {
    const { repo } = repoWithSub();
    try {
      const merged = await mergeFrom(repo, laneWith("?? NOTES.md\n M sub/keep.md"));
      expect(merged.text).toBe(ROUTING);
      expect(merged.prompt).toBe("merge background artifact");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("/task --follow", () => {
  it("streams lane output and returns a settled receipt", async () => {
    const out = capture();
    const ctx: BackgroundLaneSlashContext = { pendingTurnInput: undefined };
    const streamed: string[] = [];
    const commands = createBackgroundLaneSlashCommands<BackgroundLaneSlashContext>({
      io: { stdout: out.stdout },
      json: false,
      getBackgroundTasks: () => [],
      waitForRunningBackgroundTasks: async () => undefined,
      startBackgroundTask: async () => undefined,
      resumeBackgroundTask: async () => "",
      cancelBackgroundTask: async () => "",
      routeMergeTask: () => ({ id: "bg-1" }),
      followBackgroundTask: async (_id, onOutput) => {
        onOutput("partial output");
        return { ok: true, id: "bg-1", status: "done" };
      },
      onFollowOutput: (text) => streamed.push(text),
    });
    await commands.find((command) => command.name === "/task")!.run("/task bg-1 --follow", ctx);
    expect(streamed).toEqual([
      "partial output",
      expect.stringContaining("background task bg-1 stopped following"),
    ]);
    expect(out.text()).toBe("");
  });

  it("joins per-token deltas into whole lines, keeping the spaces between them", async () => {
    const ctx: BackgroundLaneSlashContext = { pendingTurnInput: undefined };
    const streamed: string[] = [];
    const deltas = [
      "Read",
      "ing",
      " the",
      " ",
      "file",
      "\n",
      "Fix",
      "ed",
      " one",
      " bug",
      "\n",
      "Run",
      "ning",
      " tests",
    ];
    const commands = createBackgroundLaneSlashCommands<BackgroundLaneSlashContext>({
      io: { stdout: capture().stdout },
      json: false,
      getBackgroundTasks: () => [],
      waitForRunningBackgroundTasks: async () => undefined,
      startBackgroundTask: async () => undefined,
      resumeBackgroundTask: async () => "",
      cancelBackgroundTask: async () => "",
      routeMergeTask: () => ({ id: "bg-1" }),
      followBackgroundTask: async (_id, onOutput) => {
        for (const delta of deltas) onOutput(delta);
        return { ok: true, id: "bg-1", status: "done" };
      },
      onFollowOutput: (text) => streamed.push(text),
    });
    await commands.find((command) => command.name === "/task")!.run("/task bg-1 --follow", ctx);
    // Three rows for fourteen deltas.
    expect(streamed.slice(0, -1)).toEqual(["Reading the file", "Fixed one bug", "Running tests"]);
    expect(streamed.at(-1)).toContain("background task bg-1 stopped following");
  });

  it("sends a partial line once the lane pauses", async () => {
    vi.useFakeTimers();
    try {
      const rows: string[] = [];
      const buffer = createFollowLineBuffer((text) => rows.push(text), 250);
      buffer.push("still ");
      buffer.push("thinking");
      expect(rows).toEqual([]);
      vi.advanceTimersByTime(250);
      expect(rows).toEqual(["still thinking"]);
      buffer.push(" more\n");
      buffer.end();
      expect(rows).toEqual(["still thinking", " more"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
