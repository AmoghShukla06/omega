import { describe, expect, it } from "vitest";
import { emptyChatActiveTurnQueueSnapshot, type ChatActiveTurnQueueSnapshot } from "./active-turn-command-queue.js";
import { createQueueSlashCommand, formatQueueMutationReceipt, formatQueueSnapshot } from "./queue-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "queue progress integration work",
      signalCount: 3,
      signals: ["queue", "activity", "continuation"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-queue",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /queue --json before claiming queued work readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        organCoverage: {
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          fullStackOrganCoverage: true
        }
      }
    }
  };
}

describe("queue surface", () => {
  it("renders an empty queue as a command-only human receipt", async () => {
    const out = capture();
    const command = createQueueSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getSnapshot: emptyChatActiveTurnQueueSnapshot
    });

    await command.run("/queue", undefined as never);

    expect(out.text()).toContain("active-turn queue:");
    expect(out.text()).toContain("chip    Queue: empty - no local follow-ups");
    expect(out.text()).toContain("status  idle");
    expect(out.text()).toContain("totals  queued=0 command-only=0 next-turn=0 loop=0");
    expect(out.text()).toContain("turn    no queued follow-ups; next non-command input starts a normal model turn");
    expect(out.text()).toContain("order   command-only slash entries drain only after the active turn settles; prompt text, model-turn slash, workflow slash, and unknown slash stay queued for the next model turn");
    expect(out.text()).toContain("active  active turn live; queued input stays local terminal state until the turn settles");
    expect(out.text()).toContain("empty   empty queue means no local follow-ups are waiting; /queue stays command-only");
    expect(out.text()).toContain("loading loading or tool work keeps the queue chip visible; queued input is local and not background work");
    expect(out.text()).toContain("retry   /retry --json previews failed-turn replay without starting a model turn; /retry replays only when chosen");
    expect(out.text()).toContain("blocked blocked means stop implying progress and show inspect, clear, or interrupt commands");
    expect(out.text()).toContain("items   none");
    expect(out.text()).toContain("next    /queue --json inspect local queue | /now --json inspect active turn | /status --json inspect session state | /activity --json inspect loading or recovery state | /queue clear remove queued local follow-ups | /stop or /cancel abort active turn");
    expect(out.text()).toContain("card    Queue recovery state=empty active=false queued=0 command-only=0 next-turn=0 loop=0");
    expect(out.text()).toContain("recover /retry --json preview replay | /queue --json inspect local follow-ups | /queue clear remove local follow-ups | /retry replay when chosen");
    expect(out.text()).toContain("drain   command-only slash entries drain only after the active turn settles; prompt text, model-turn slash, workflow slash, and unknown slash stay queued for the next model turn");
    expect(out.text()).toContain("stops   /stop and /cancel abort the active turn immediately and are never queued");
    expect(out.text()).toContain("inspect /queue --json | /now --json | /actions --json | /status --json | /activity --json");
    expect(out.text()).toContain("safety  command-only receipt; no shell, network, writes, secrets, or model turn");

    const compactOut = capture();
    const compactCommand = createQueueSlashCommand({
      io: { stdout: compactOut.stdout },
      json: false,
      compactIdle: true,
      getSnapshot: emptyChatActiveTurnQueueSnapshot
    });
    await compactCommand.run("/queue", undefined as never);
    expect(compactOut.text()).toContain("status  idle (nothing queued)");
    expect(compactOut.text()).not.toContain("stream  ");
  });

  it("emits queued command and next-turn input snapshots as JSON", async () => {
    const out = capture();
    const command = createQueueSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getSnapshot: () => activeSnapshot()
    });

    await command.run("/queued --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      queue: ChatActiveTurnQueueSnapshot;
      queueSurface: {
        protocol: string;
        status: string;
        summary: string;
        chip: { text: string; tone: string };
        language: { active: string; empty: string; loading: string; streaming: string; retry: string; blocked: string };
        guidance: { activeTurn: string; drainOrder: string; recovery: string };
        nextSafeActions: readonly { command: string; detail: string }[];
        recoveryCard: {
          title: string;
          state: string;
          detail: string;
          metadata: {
            activeTurn: boolean;
            queued: number;
            afterTurnCommands: number;
            nextTurnInputs: number;
            loopCommands: number;
          };
          commands: Record<string, string>;
        };
        drainPolicy: Record<string, string>;
        commands: { inspect: readonly string[]; manage: readonly string[]; stopCancel: readonly string[]; recovery: readonly string[] };
        safety: Record<string, boolean>;
      };
    };
    expect(parsed.queue).toEqual(expect.objectContaining({
      protocol: "omega-chat-active-turn-queue/v0",
      status: "active",
      activeTurn: true,
      totals: {
        queued: 2,
        afterTurnCommands: 1,
        nextTurnInputs: 1,
        loopCommands: 0
      },
      safety: expect.objectContaining({ commandOnly: true, modelTurn: false })
    }));
    expect(parsed.queue.items).toEqual([
      expect.objectContaining({ id: 1, kind: "command-only-slash", input: "/status --json", drain: "after-active-turn", token: "/status" }),
      expect.objectContaining({ id: 2, kind: "next-turn-prompt", input: "write tests next", drain: "next-model-turn" })
    ]);
    expect(parsed.queueSurface).toEqual(expect.objectContaining({
      protocol: "omega-chat-queue-surface/v0",
      status: "active",
      summary: "active turn live; queued=2 local follow-ups (command-only=1, next-turn=1, loop=0)",
      chip: {
        text: "Queue: active - 2 queued follow-ups (1 command-only slash, 1 next-turn input, 0 loop commands)",
        tone: "active"
      },
      language: expect.objectContaining({
        active: expect.stringContaining("active turn live"),
        empty: expect.stringContaining("/queue stays command-only"),
        loading: expect.stringContaining("queue chip visible"),
        retry: expect.stringContaining("/retry --json previews")
      }),
      guidance: expect.objectContaining({
        activeTurn: expect.stringContaining("current turn is still live"),
        drainOrder: expect.stringContaining("command-only slash entries drain only"),
        recovery: expect.stringContaining("/queue clear remove local follow-ups")
      }),
      nextSafeActions: [
        { command: "/queue --json", detail: "inspect local queue" },
        { command: "/now --json", detail: "inspect active turn" },
        { command: "/status --json", detail: "inspect session state" },
        { command: "/activity --json", detail: "inspect loading or recovery state" },
        { command: "/queue clear", detail: "remove queued local follow-ups" },
        { command: "/stop or /cancel", detail: "abort active turn" }
      ],
      recoveryCard: expect.objectContaining({
        title: "Queue recovery",
        state: "active",
        detail: "active turn is live; inspect queue state before clearing or retrying",
        metadata: {
          activeTurn: true,
          queued: 2,
          afterTurnCommands: 1,
          nextTurnInputs: 1,
          loopCommands: 0
        },
        commands: {
          preview: "/retry --json",
          inspect: "/queue --json",
          clear: "/queue clear",
          replay: "/retry"
        }
      }),
      drainPolicy: expect.objectContaining({
        commandOnlySlash: "command-only slash entries drain only after the active turn settles",
        nextTurnInput: "prompt text, model-turn slash, workflow slash, and unknown slash stay queued for the next model turn",
        stopCancel: "/stop and /cancel abort the active turn immediately and are never queued"
      }),
      commands: {
        inspect: ["/queue --json", "/now --json", "/actions --json", "/status --json", "/activity --json"],
        manage: ["/queue remove <id>", "/queue edit <id> <text>", "/queue move <id> <position>", "/queue clear"],
        stopCancel: ["/stop", "/cancel"],
        recovery: ["/retry --json", "/retry", "/now --json", "/actions --json", "/status --json", "/activity --json", "/queue --json", "/queue clear"]
      },
      safety: expect.objectContaining({ commandOnly: true, modelTurn: false })
    }));
  });

  it("threads workflow cockpit evidence through queue snapshots and mutations", async () => {
    const snapshotOut = capture();
    const snapshotCommand = createQueueSlashCommand({
      io: { stdout: snapshotOut.stdout },
      json: false,
      getSnapshot: () => activeSnapshot(),
      getLastWorkflowReceipt: workflowReceipt
    });

    await snapshotCommand.run("/turn-queue --json", undefined as never);

    const parsedSnapshot = JSON.parse(snapshotOut.text()) as {
      queueSurface: {
        workflow: {
          summary: string;
          blocker?: string;
          last: { available: boolean };
        };
      };
    };
    expect(parsedSnapshot.queueSurface.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /queue --json before claiming queued work readiness.",
      blocker: "needs setup: next action Inspect /queue --json before claiming queued work readiness.",
      last: { available: true }
    });

    const humanOut = capture();
    const humanCommand = createQueueSlashCommand({
      io: { stdout: humanOut.stdout },
      json: false,
      getSnapshot: () => activeSnapshot(),
      getLastWorkflowReceipt: workflowReceipt
    });
    await humanCommand.run("/queue", undefined as never);
    expect(humanOut.text()).toContain("workflow needs setup: next action Inspect /queue --json before claiming queued work readiness.");
    expect(humanOut.text()).toContain("inspect=/route last --json");
    expect(humanOut.text()).toContain("control=/route elastic|auto|direct|organism|society");

    const mutationOut = capture();
    const mutationCommand = createQueueSlashCommand({
      io: { stdout: mutationOut.stdout },
      json: false,
      clearItems: () => ({
        protocol: "omega-chat-active-turn-queue-mutation/v0",
        action: "clear",
        status: "cleared",
        removed: activeSnapshot().items,
        blocked: [],
        totals: {
          before: activeSnapshot().totals,
          after: emptyChatActiveTurnQueueSnapshot().totals
        },
        inspect: activeSnapshot().inspect,
        safety: activeSnapshot().safety
      }),
      getLastWorkflowReceipt: workflowReceipt
    });

    await mutationCommand.run("/queue clear --json", undefined as never);
    await mutationCommand.run("/queue clear", undefined as never);

    const mutationJsonLine = mutationOut.text().split("\n")[0] ?? "";
    const parsedMutation = JSON.parse(mutationJsonLine) as {
      queueSurface: {
        workflow: {
          summary: string;
          blocker?: string;
          last: { available: boolean };
        };
      };
    };
    expect(parsedMutation.queueSurface.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /queue --json before claiming queued work readiness.",
      blocker: "needs setup: next action Inspect /queue --json before claiming queued work readiness.",
      last: { available: true }
    });
    expect(mutationOut.text().slice(mutationJsonLine.length)).toContain("workflow needs setup: next action Inspect /queue --json before claiming queued work readiness.");
  });

  it("keeps idle next-turn follow-ups visible after the active turn settles", () => {
    const snapshot = idleQueuedSnapshot();
    const human = formatQueueSnapshot(snapshot, false);

    expect(human).toContain("status  idle");
    expect(human).toContain("totals  queued=1 command-only=0 next-turn=1 loop=0");
    expect(human).toContain("chip    Queue: ready - 1 queued follow-up (0 command-only slashes, 1 next-turn input, 0 loop commands)");
    expect(human).toContain("turn    1 queued follow-up remains local for the following model turn; inspect or clear before sending new work");
    expect(human).toContain("#1 prompt next turn    next model turn       write tests next");
    expect(human).not.toContain("no queued follow-ups; next non-command input starts a normal model turn");

    const parsed = JSON.parse(formatQueueSnapshot(snapshot, true)) as {
      queueSurface: {
        summary: string;
        chip: { text: string; tone: string };
        recoveryCard: { state: string; metadata: { activeTurn: boolean; queued: number; nextTurnInputs: number } };
        guidance: { activeTurn: string };
      };
    };
    expect(parsed.queueSurface.summary).toBe("queue ready with 1 local follow-up; next-turn=1, command-only=0, loop=0");
    expect(parsed.queueSurface.chip).toEqual({
      text: "Queue: ready - 1 queued follow-up (0 command-only slashes, 1 next-turn input, 0 loop commands)",
      tone: "queued"
    });
    expect(parsed.queueSurface.recoveryCard).toEqual(expect.objectContaining({
      state: "queued",
      metadata: expect.objectContaining({ activeTurn: false, queued: 1, nextTurnInputs: 1 })
    }));
    expect(parsed.queueSurface.guidance.activeTurn).toBe("1 queued follow-up remains local for the following model turn; inspect or clear before sending new work");
  });

  it("renders queued items in human output", () => {
    expect(formatQueueSnapshot(activeSnapshot(), false)).toContain("#1 command after turn  after current turn    /status --json");
    expect(formatQueueSnapshot(activeSnapshot(), false)).toContain("#2 prompt next turn    next model turn       write tests next");
    expect(formatQueueSnapshot(activeSnapshot(), false)).toContain("manage  /queue remove <id> | /queue edit <id> <text> | /queue move <id> <position> | /queue clear");
    expect(formatQueueSnapshot(activeSnapshot(), false)).toContain("inspect /queue --json | /now --json | /actions --json | /status --json | /activity --json");
    expect(formatQueueSnapshot(activeSnapshot(), false)).toContain("recover /retry --json preview replay | /queue --json inspect local follow-ups | /queue clear remove local follow-ups | /retry replay when chosen");
    expect(formatQueueSnapshot(activeSnapshot(), false)).toContain("drain   command-only slash entries drain only after the active turn settles; prompt text, model-turn slash, workflow slash, and unknown slash stay queued for the next model turn");
  });

  it("runs queue remove and clear as command-only mutation receipts", async () => {
    const out = capture();
    const command = createQueueSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      removeItem: (id) => ({
        protocol: "omega-chat-active-turn-queue-mutation/v0",
        action: "remove",
        status: "removed",
        requestedId: id,
        removed: [activeSnapshot().items[0]!],
        blocked: [],
        totals: {
          before: activeSnapshot().totals,
          after: emptyChatActiveTurnQueueSnapshot().totals
        },
        inspect: activeSnapshot().inspect,
        safety: activeSnapshot().safety
      }),
      clearItems: () => ({
        protocol: "omega-chat-active-turn-queue-mutation/v0",
        action: "clear",
        status: "cleared",
        removed: activeSnapshot().items,
        blocked: [],
        totals: {
          before: activeSnapshot().totals,
          after: emptyChatActiveTurnQueueSnapshot().totals
        },
        inspect: activeSnapshot().inspect,
        safety: activeSnapshot().safety
      })
    });

    await command.run("/queue remove 1 --json", undefined as never);
    await command.run("/queue clear", undefined as never);

    const jsonLine = out.text().split("\n")[0] ?? "";
    expect(JSON.parse(jsonLine) as unknown).toEqual({
      queueMutation: expect.objectContaining({
        protocol: "omega-chat-active-turn-queue-mutation/v0",
        action: "remove",
        status: "removed",
        requestedId: 1
      }),
      queueSurface: expect.objectContaining({
        protocol: "omega-chat-queue-surface/v0",
        status: "removed",
        commands: expect.objectContaining({
          inspect: ["/queue --json", "/now --json", "/actions --json", "/status --json", "/activity --json"],
          recovery: ["/retry --json", "/retry", "/now --json", "/actions --json", "/status --json", "/activity --json", "/queue --json", "/queue clear"]
        })
      })
    });
    const humanReceipt = out.text().slice(jsonLine.length);
    expect(humanReceipt).toContain("queue clear:");
    expect(humanReceipt).toContain("chip    Queue: empty - no local follow-ups");
    expect(humanReceipt).toContain("status  cleared");
    expect(humanReceipt).toContain("state   cleared: local queued follow-ups were removed");
    expect(humanReceipt).toContain("removed #1 command-only-slash");
    expect(humanReceipt).toContain("next    /queue --json inspect local queue | /now --json inspect active turn | /status --json inspect session state | /activity --json inspect loading or recovery state | /queue clear remove queued local follow-ups | /stop or /cancel abort active turn");
    expect(humanReceipt).toContain("card    Queue recovery state=empty active=false queued=0 command-only=0 next-turn=0 loop=0");
    expect(humanReceipt).toContain("recover /retry --json preview replay | /queue --json inspect local follow-ups | /queue clear remove local follow-ups | /retry replay when chosen");
  });

  it("renders blocked queue mutations with recovery metadata", () => {
    const receipt = {
      protocol: "omega-chat-active-turn-queue-mutation/v0",
      action: "remove",
      status: "blocked",
      requestedId: 2,
      removed: [],
      blocked: [
        {
          id: 2,
          input: "write tests next",
          preview: "write tests next",
          reason: "input-buffer-not-controllable",
          next: "Use /stop or /cancel to abort the active turn; next-turn input remains queued until the readline buffer can remove it."
        }
      ],
      totals: {
        before: idleQueuedSnapshot().totals,
        after: idleQueuedSnapshot().totals
      },
      inspect: activeSnapshot().inspect,
      safety: activeSnapshot().safety
    } as const;

    const human = formatQueueMutationReceipt(receipt, false);
    expect(human).toContain("queue remove:");
    expect(human).toContain("chip    Queue: blocked - inspect before retry (0 command-only slashes, 1 next-turn input, 0 loop commands)");
    expect(human).toContain("status  blocked");
    expect(human).toContain("state   blocked: buffered next-turn input could not be edited safely; inspect before retrying");
    expect(human).toContain("blocked #2 input-buffer-not-controllable write tests next");
    expect(human).toContain("blocked-next #2 Use /stop or /cancel to abort the active turn; next-turn input remains queued until the readline buffer can remove it.");
    expect(human).toContain("blocked-hint inspect with /queue --json, /now --json, or /status --json before trying again");
    expect(human).toContain("card    Queue recovery state=blocked active=true queued=1 command-only=0 next-turn=1 loop=0");

    const parsed = JSON.parse(formatQueueMutationReceipt(receipt, true)) as {
      queueSurface: {
        summary: string;
        chip: { tone: string };
        recoveryCard: {
          state: string;
          detail: string;
          metadata: { activeTurn: boolean; queued: number; nextTurnInputs: number };
        };
      };
    };
    expect(parsed.queueSurface.summary).toBe("queue remove blocked; inspect state before retrying or interrupting");
    expect(parsed.queueSurface.chip.tone).toBe("blocked");
    expect(parsed.queueSurface.recoveryCard).toEqual(expect.objectContaining({
      state: "blocked",
      detail: "queue edit is blocked by buffered input; inspect state or interrupt the active turn",
      metadata: expect.objectContaining({ activeTurn: true, queued: 1, nextTurnInputs: 1 })
    }));
  });

  it("rejects invalid queue mutation arguments", async () => {
    const out = capture();
    const command = createQueueSlashCommand({
      io: { stdout: out.stdout },
      json: true
    });

    await command.run("/queue remove nope --json", undefined as never);

    expect(JSON.parse(out.text()) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/queue",
        reason: "unexpected-arguments",
        args: "remove nope --json",
        valid: ["--json", "remove <id>", "edit <id> <text>", "move <id> <position>", "clear"]
      })
    });
  });

  it("runs /queue edit with verbatim multi-word text and a trailing --json flag", async () => {
    const out = capture();
    let editedWith: { id: number; text: string } | undefined;
    const command = createQueueSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      editItem: (id, text) => {
        editedWith = { id, text };
        return {
          protocol: "omega-chat-active-turn-queue-mutation/v0",
          action: "edit",
          status: "edited",
          requestedId: id,
          removed: [],
          edited: [{
            id,
            input: text,
            preview: text,
            kind: "command-only-slash",
            disposition: "consume",
            drain: "after-active-turn"
          }],
          blocked: [],
          totals: {
            before: { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 },
            after: { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 }
          },
          inspect: emptyChatActiveTurnQueueSnapshot().inspect,
          safety: emptyChatActiveTurnQueueSnapshot().safety
        };
      }
    });

    await command.run("/queue edit 1 /status --json verbose --json", undefined as never);

    // The trailing --json is consumed as a flag (and forces a JSON receipt); the rest
    // is preserved verbatim including the inner --json token and spaces.
    expect(editedWith).toEqual({ id: 1, text: "/status --json verbose" });
    const parsed = JSON.parse(out.text()) as {
      queueMutation: { action: string; status: string; requestedId: number; edited: { input: string }[] };
    };
    expect(parsed.queueMutation.action).toBe("edit");
    expect(parsed.queueMutation.status).toBe("edited");
    expect(parsed.queueMutation.requestedId).toBe(1);
    expect(parsed.queueMutation.edited).toEqual([expect.objectContaining({ input: "/status --json verbose" })]);
  });

  it("renders a human edit receipt when no --json flag is present", async () => {
    const out = capture();
    const command = createQueueSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      editItem: (id, text) => ({
        protocol: "omega-chat-active-turn-queue-mutation/v0",
        action: "edit",
        status: "edited",
        requestedId: id,
        removed: [],
        edited: [{
          id,
          input: text,
          preview: text,
          kind: "command-only-slash",
          disposition: "consume",
          drain: "after-active-turn"
        }],
        blocked: [],
        totals: {
          before: { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 },
          after: { queued: 1, afterTurnCommands: 1, nextTurnInputs: 0, loopCommands: 0 }
        },
        inspect: emptyChatActiveTurnQueueSnapshot().inspect,
        safety: emptyChatActiveTurnQueueSnapshot().safety
      })
    });

    await command.run("/queue edit 2 refine the plan", undefined as never);

    expect(out.text()).toContain("queue edit:");
    expect(out.text()).toContain("status  edited");
    expect(out.text()).toContain("edited #2");
    expect(out.text()).toContain("refine the plan");
  });

  it("falls back to a blocked receipt when /queue edit has no editItem handler", async () => {
    const out = capture();
    const command = createQueueSlashCommand({
      io: { stdout: out.stdout },
      json: true
    });

    await command.run("/queue edit 1 /status --json", undefined as never);

    const parsed = JSON.parse(out.text()) as { queueMutation: { action: string; status: string; requestedId: number } };
    expect(parsed.queueMutation.action).toBe("edit");
    expect(parsed.queueMutation.status).toBe("blocked");
    expect(parsed.queueMutation.requestedId).toBe(1);
  });
});

function activeSnapshot(): ChatActiveTurnQueueSnapshot {
  return {
    ...emptyChatActiveTurnQueueSnapshot(),
    status: "active",
    activeTurn: true,
    totals: {
      queued: 2,
      afterTurnCommands: 1,
      nextTurnInputs: 1,
      loopCommands: 0
    },
    items: [
      {
        id: 1,
        input: "/status --json",
        preview: "/status --json",
        kind: "command-only-slash",
        disposition: "consume",
        drain: "after-active-turn",
        token: "/status",
        turnEffect: "command-only"
      },
      {
        id: 2,
        input: "write tests next",
        preview: "write tests next",
        kind: "next-turn-prompt",
        disposition: "queue",
        drain: "next-model-turn"
      }
    ]
  };
}

function idleQueuedSnapshot(): ChatActiveTurnQueueSnapshot {
  return {
    ...emptyChatActiveTurnQueueSnapshot(),
    totals: {
      queued: 1,
      afterTurnCommands: 0,
      nextTurnInputs: 1,
      loopCommands: 0
    },
    items: [
      {
        id: 1,
        input: "write tests next",
        preview: "write tests next",
        kind: "next-turn-prompt",
        disposition: "queue",
        drain: "next-model-turn"
      }
    ]
  };
}
