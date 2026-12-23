import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  type AgentSpec,
  type DurableRunCheckpoint,
  type DurableRunCreate,
  type DurableRunPatch,
  type DurableRunRecord,
  type DurableRunStatus,
  type DurableRunStore,
  type Message
} from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { createSessionLifecycleSlashCommands } from "./session-lifecycle-surface.js";
import { orderedChatSessionIds } from "./session-controls.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";
import { drainPendingSessionHandoffs, memorySessionHandoffStore, type SessionHandoffStore } from "./session-handoff.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "test",
  model: "fixture",
  sandbox: { mode: "none" }
};

const CHAT_SESSION_METADATA_KEY = "chatSessionId";
const CHAT_TRANSCRIPT_METADATA_KEY = "transcript";

class CountingDurableRunStore implements DurableRunStore {
  readonly inner = new InMemoryDurableRunStore();
  creates = 0;
  updates = 0;

  async create(run: DurableRunCreate): Promise<DurableRunRecord> {
    this.creates += 1;
    return this.inner.create(run);
  }

  async get(id: string): Promise<DurableRunRecord | undefined> {
    return this.inner.get(id);
  }

  async list(status?: DurableRunStatus): Promise<DurableRunRecord[]> {
    return this.inner.list(status);
  }

  async update(id: string, patch: DurableRunPatch): Promise<DurableRunRecord> {
    this.updates += 1;
    return this.inner.update(id, patch);
  }

  async checkpoint(id: string, checkpoint: Omit<DurableRunCheckpoint, "id" | "createdAt">): Promise<DurableRunRecord> {
    return this.inner.checkpoint(id, checkpoint);
  }

  resetCounts(): void {
    this.creates = 0;
    this.updates = 0;
  }
}

interface Harness {
  readonly store: CountingDurableRunStore;
  readonly history: Message[];
  readonly output: () => string;
  readonly run: (line: string) => Promise<void>;
  readonly callbacks: {
    archivedAt: string | undefined;
    deleted: number;
    resumedTurns: number[];
    restoredTaskTreeReceiptIds: string[];
  };
}

interface HarnessOptions {
  readonly globalJson?: boolean;
  readonly workspaceRoot?: string;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly handoffStore?: SessionHandoffStore;
  readonly runnerArmed?: () => boolean;
}

async function createHarness(options: boolean | HarnessOptions = false): Promise<Harness> {
  const globalJson = typeof options === "boolean" ? options : options.globalJson ?? false;
  const workspaceRoot = typeof options === "boolean" ? "/workspace" : options.workspaceRoot ?? "/workspace";
  const store = new CountingDurableRunStore();
  const history: Message[] = [
    { role: "user", content: "first persistent turn" },
    { role: "assistant", content: "first reply" }
  ];
  const currentRecord = await store.create({
    agent: AGENT,
    input: { input: "", sessionId: "current-session", workspaceId: "project-a" },
    metadata: {
      [CHAT_SESSION_METADATA_KEY]: "current-session",
      [CHAT_TRANSCRIPT_METADATA_KEY]: transcript(history),
      projectId: "project-a"
    }
  });
  const chunks: string[] = [];
  const callbacks = {
    archivedAt: undefined as string | undefined,
    deleted: 0,
    resumedTurns: [] as number[],
    restoredTaskTreeReceiptIds: [] as string[]
  };
  const commands = createSessionLifecycleSlashCommands({
    io: { stdout: { write: (value: string) => { chunks.push(value); return true; } } },
    json: globalJson,
    sessionStore: store,
    agent: AGENT,
    sessionId: "current-session",
    projectId: "project-a",
    workspaceRoot,
    sessionRecordId: currentRecord.id,
    history,
    ...(typeof options !== "boolean" && options.getLastWorkflowReceipt !== undefined
      ? { getLastWorkflowReceipt: options.getLastWorkflowReceipt }
      : {}),
    ...(typeof options !== "boolean" && options.handoffStore !== undefined
      ? { handoffStore: options.handoffStore }
      : {}),
    ...(typeof options !== "boolean" && options.runnerArmed !== undefined
      ? { runnerArmed: options.runnerArmed }
      : {}),
    afterArchive: async (archivedAt) => {
      callbacks.archivedAt = archivedAt;
    },
    afterDelete: async () => {
      callbacks.deleted += 1;
    },
    afterResume: async (turns) => {
      callbacks.resumedTurns.push(turns);
    },
    restoreTaskTreeReceipts: (receipts) => {
      callbacks.restoredTaskTreeReceiptIds.push(...receipts.map((receipt) => receipt.id));
      return receipts.length;
    }
  });
  store.resetCounts();
  return {
    store,
    history,
    output: () => chunks.join(""),
    run: async (line: string) => {
      const token = line.trim().split(/\s+/, 1)[0] ?? "";
      const command = commands.find((candidate): candidate is ChatSlashCommand<unknown> =>
        candidate.name === token || Boolean(candidate.aliases?.includes(token))
      );
      if (command === undefined) {
        throw new Error(`No command for ${line}`);
      }
      await command.run(line, {});
    },
    callbacks
  };
}

describe("session lifecycle slash commands", () => {
	  it("routes /continue as a resume alias with alias-aware command errors", async () => {
	    const h = await createHarness();

    await h.run("/fork branch-a --json");
    h.history.length = 0;
    await h.run("/continue branch-a --json");

    expect(h.history.map((message) => message.content)).toEqual(["first persistent turn", "first reply"]);
    expect(h.callbacks.resumedTurns).toEqual([1]);
    // W1-12: /fork already SWITCHED the live session into branch-a, so this /continue lands on the
    // session it is already in — receipted honestly (switched: false, current === loaded).
    expect(jsonLines(h.output())).toEqual(expect.arrayContaining([
      {
        resume: {
          ok: true,
          switched: false,
          sessionId: "branch-a",
          loadedSessionId: "branch-a",
          previousSessionId: "branch-a",
          turns: 1,
          currentSessionId: "branch-a"
        }
      }
    ]));

    const missing = await createHarness();
    await missing.run("/continue --json");
    expect(jsonLines(missing.output())[0]).toEqual({
      commandError: expect.objectContaining({
        input: "/continue --json",
        token: "/continue",
        reason: "missing-arguments",
        detail: "missing session id",
        sessions: [
          expect.objectContaining({ index: 1, id: "current-session", current: true, turns: 1 })
        ]
      })
	    });
	  });

  it("searches the current transcript as command-only JSON with transcript aliases", async () => {
    const h = await createHarness();
    h.history.push(
      { role: "user", content: "second turn asks about release UX" },
      { role: "assistant", content: "release UX reply with loading states" }
    );

    await h.run("/search release --json");

    expect(h.store.creates).toBe(0);
    expect(h.store.updates).toBe(0);

    const receipt = jsonLines(h.output())[0] as { history: Record<string, unknown> };
    expect(receipt.history).toMatchObject({
      protocol: "omega-chat-history/v0",
      command: "/history",
      invokedAs: "/search",
      ok: true,
      mode: "search",
      query: "release",
      sessionId: "current-session",
      projectId: "project-a",
      turns: 2,
      messages: 4,
      matches: 2,
      shown: 2,
      omitted: 0,
      limit: 12,
      safety: {
        modelTurn: false,
        runsShell: false,
        liveNetwork: false,
        writes: false,
        readsWorkspace: false,
        readsSecrets: false
      }
    });
    expect(receipt.history.results).toEqual([
      expect.objectContaining({ index: 3, turn: 2, role: "user", excerpt: expect.stringContaining("release UX") }),
      expect.objectContaining({ index: 4, turn: 2, role: "assistant", excerpt: expect.stringContaining("release UX") })
    ]);
    expect(receipt.history.next).toEqual(expect.arrayContaining(["/export --json", "/handoff --json", "/sessions --json"]));
  });

  it("threads workflow cockpit evidence through history JSON and human receipts", async () => {
    const h = await createHarness({ getLastWorkflowReceipt: workflowReceipt });
    h.history.push(
      { role: "user", content: "second turn asks about recovery UX" },
      { role: "assistant", content: "recovery UX reply with history states" }
    );

    await h.run("/search recovery --json");

    const receipt = jsonLines(h.output())[0] as {
      history: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        safety: { modelTurn: boolean };
      };
    };
    expect(receipt.history).toMatchObject({
      workflow: {
        summary: "needs setup: next action Inspect /history --json before claiming transcript recovery readiness.",
        blocker: "needs setup: next action Inspect /history --json before claiming transcript recovery readiness.",
        last: { available: true }
      },
      safety: { modelTurn: false }
    });

    const human = await createHarness({ getLastWorkflowReceipt: workflowReceipt });
    await human.run("/transcript");
    expect(human.output()).toContain("workflow needs setup: next action Inspect /history --json before claiming transcript recovery readiness.");
    expect(human.output()).toContain("inspect=/route last --json");
    expect(human.output()).toContain("control=/route elastic|auto|direct|organism|society");

    const empty = await createHarness({ getLastWorkflowReceipt: workflowReceipt });
    empty.history.length = 0;
    await empty.run("/history");
    expect(empty.output()).toContain("Transcript is empty.");
    expect(empty.output()).toContain("Workflow: needs setup: next action Inspect /history --json before claiming transcript recovery readiness.");
  });

  it("exposes a failed turn as one searchable JSON and human failure row", async () => {
    const h = await createHarness();
    h.history.push(
      { role: "user", content: "run the task" },
      {
        role: "assistant",
        content: "Turn failed: provider disconnected\n\nPartial answer:\nstarted",
        metadata: {
          omegaFailedTurn: {
            protocol: "omega-chat-failed-turn/v1",
            version: 1,
            partialText: "started",
            error: "provider disconnected",
            toolCalls: [],
            toolResults: [],
            outputs: []
          }
        }
      }
    );

    await h.run("/history --json");
    const receipt = jsonLines(h.output())[0] as { history: { results: Array<Record<string, unknown>> } };
    expect(receipt.history.results[3]).toMatchObject({
      role: "assistant",
      failedTurn: expect.objectContaining({ protocol: "omega-chat-failed-turn/v1", error: "provider disconnected" })
    });

    const human = await createHarness();
    human.history.push(...h.history);
    await human.run("/history");
    expect(human.output()).toContain("failure (turn 3)");
    expect(human.output()).toContain("Turn failed: provider disconnected");
  });

  it("renders recent transcript history for humans without mutating the session store", async () => {
    const h = await createHarness();

    await h.run("/transcript");

    expect(h.output()).toContain("recent history: 2/2 message(s) in 1 turn(s).");
    expect(h.output()).toContain("1. user (turn 1): first persistent turn");
    expect(h.output()).toContain("2. assistant (turn 1): first reply");
    expect(h.output()).toContain("Next: /history <query> --json | /export --json | /handoff --json");
    expect(h.store.creates).toBe(0);
    expect(h.store.updates).toBe(0);
  });

  it("accepts boundary JSON flags while preserving the freeform history query", async () => {
    const h = await createHarness();

    await h.run("/find --json first persistent");

    const receipt = jsonLines(h.output())[0] as { history: Record<string, unknown> };
    expect(receipt.history).toMatchObject({
      command: "/history",
      invokedAs: "/find",
      mode: "search",
      query: "first persistent",
      matches: 1,
      shown: 1
    });
    expect(receipt.history.results).toEqual([
      expect.objectContaining({ index: 1, role: "user", excerpt: expect.stringContaining("first persistent turn") })
    ]);
  });

  it("exports the current transcript to JSON stdout without a model turn or file write", async () => {
    const h = await createHarness();

    await h.run("/export --json");

    expect(h.store.creates).toBe(0);
    expect(h.store.updates).toBe(0);

    const receipt = jsonLines(h.output())[0] as { export: Record<string, unknown> };
    expect(receipt.export).toMatchObject({
      protocol: "omega-chat-transcript-export/v0",
      command: "/export",
      ok: true,
      target: "stdout",
      format: "markdown",
      sessionId: "current-session",
      projectId: "project-a",
      turns: 1,
      messages: 2,
      writes: false,
      contentIncluded: true,
      modelTurn: false
    });
    expect(receipt.export).not.toHaveProperty("path");

    const content = receipt.export.content;
    expect(typeof content).toBe("string");
    expect(content).toContain("# Omega Chat Transcript");
    expect(content).toContain("Session: current-session");
    expect(content).toContain("Project: project-a");
    expect(content).toContain("## 1. user");
    expect(content).toContain("first persistent turn");
    expect(content).toContain("## 2. assistant");
    expect(content).toContain("first reply");
  });

  it("threads workflow cockpit evidence through transcript export receipts", async () => {
    const h = await createHarness({ getLastWorkflowReceipt: exportWorkflowReceipt });

    await h.run("/export --json");

    const receipt = jsonLines(h.output())[0] as {
      export: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        contentIncluded: boolean;
        modelTurn: boolean;
        writes: boolean;
      };
    };
    expect(receipt.export).toMatchObject({
      workflow: {
        summary: "needs setup: next action Inspect /export --json before claiming transcript export readiness.",
        blocker: "needs setup: next action Inspect /export --json before claiming transcript export readiness.",
        last: { available: true }
      },
      contentIncluded: true,
      modelTurn: false,
      writes: false
    });

    const human = await createHarness({ getLastWorkflowReceipt: exportWorkflowReceipt });
    await human.run("/export");
    expect(human.output()).toContain("Workflow: needs setup: next action Inspect /export --json before claiming transcript export readiness.");
    expect(human.output()).toContain("inspect=/route last --json");
    expect(human.output()).toContain("control=/route elastic|auto|direct|organism|society");

    const empty = await createHarness({ getLastWorkflowReceipt: exportWorkflowReceipt });
    empty.history.length = 0;
    await empty.run("/export --json");
    const emptyReceipt = jsonLines(empty.output())[0] as {
      export: {
        ok: boolean;
        reason: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(emptyReceipt.export).toMatchObject({
      ok: false,
      reason: "empty_transcript",
      workflow: {
        summary: "needs setup: next action Inspect /export --json before claiming transcript export readiness.",
        blocker: "needs setup: next action Inspect /export --json before claiming transcript export readiness.",
        last: { available: true }
      }
    });
  });

  it("exports the current transcript as markdown under a temporary workspace file", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-chat-export-"));
    try {
      const h = await createHarness({ workspaceRoot });

      await h.run("/export transcripts/current.md --json");

      const exportPath = path.join(workspaceRoot, "transcripts", "current.md");
      const receipt = jsonLines(h.output())[0] as { export: Record<string, unknown> };
      expect(receipt.export).toMatchObject({
        protocol: "omega-chat-transcript-export/v0",
        ok: true,
        target: "workspace-file",
        format: "markdown",
        path: "transcripts/current.md",
        absolutePath: exportPath,
        writes: true,
        contentIncluded: false,
        modelTurn: false
      });
      expect(receipt.export).not.toHaveProperty("content");

      const content = await readFile(exportPath, "utf8");
      expect(content).toContain("# Omega Chat Transcript");
      expect(content).toContain("Session: current-session");
      expect(content).toContain("first persistent turn");
      expect(content).toContain("first reply");
      expect(h.store.creates).toBe(0);
      expect(h.store.updates).toBe(0);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("stamps the post-switch session id on /history and /export after /resume (finding 31)", async () => {
    const h = await createHarness(true);
    await h.store.create({
      agent: AGENT,
      input: { input: "", sessionId: "resumed-session", workspaceId: "project-a" },
      metadata: {
        [CHAT_SESSION_METADATA_KEY]: "resumed-session",
        [CHAT_TRANSCRIPT_METADATA_KEY]: transcript([
          { role: "user", content: "resumed question" },
          { role: "assistant", content: "resumed answer" }
        ]),
        projectId: "project-a"
      }
    });

    await h.run("/resume resumed-session");
    await h.run("/history");
    await h.run("/export");

    const lines = jsonLines(h.output());
    const resume = lines[0] as { resume: Record<string, unknown> };
    expect(resume.resume).toMatchObject({ ok: true, switched: true, sessionId: "resumed-session" });
    // Both provenance surfaces must agree with the switch receipt — never the frozen startup id.
    const historyReceipt = lines[1] as { history: Record<string, unknown> };
    expect(historyReceipt.history).toMatchObject({ sessionId: "resumed-session" });
    const exportReceipt = lines[2] as { export: { sessionId: string; content: string } };
    expect(exportReceipt.export.sessionId).toBe("resumed-session");
    expect(exportReceipt.export.content).toContain("Session: resumed-session");
    expect(exportReceipt.export.content).not.toContain("Session: current-session");
  });

  it("rejects outside-workspace export paths with invalid-path before writing", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-chat-export-"));
    try {
      const h = await createHarness({ workspaceRoot });

      await h.run("/export ../outside.md --json");

      expect(jsonLines(h.output())[0]).toEqual({
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/export ../outside.md --json",
          token: "/export",
          reason: "invalid-path",
          args: "../outside.md",
          detail: "export path must stay inside the current workspace"
        })
      });
      expect(h.store.creates).toBe(0);
      expect(h.store.updates).toBe(0);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("restores durable task-tree receipts on resume so parked work stays continuable", async () => {
    const h = await createHarness();
    await h.store.create({
      agent: AGENT,
      input: { input: "", sessionId: "parked-session", workspaceId: "project-a" },
      metadata: {
        [CHAT_SESSION_METADATA_KEY]: "parked-session",
        [CHAT_TRANSCRIPT_METADATA_KEY]: transcript([
          { role: "user", content: "distribute the work" },
          { role: "assistant", content: "task tree dispatched" }
        ]),
        projectId: "project-a",
        taskTreeReceipts: [
          {
            id: "receipt-parked-1",
            protocol: "omega-chat-task-tree-receipt/v0",
            tool: "dispatch_task_tree",
            createdAt: "2026-07-02T00:00:00.000Z",
            turn: 1,
            runId: "run-parked-1",
            task: "parked multi-part job",
            nodeCount: 1,
            receipt: {
              protocol: "omega-chat-task-dispatch/v0",
              planProtocol: "omega-chat-task-plan/v0",
              mode: "tree",
              task: "parked multi-part job",
              nodes: [
                {
                  id: "write-notes",
                  title: "Write notes",
                  objective: "create notes/alpha.md",
                  role: "coder",
                  lane: "coder"
                }
              ]
            }
          }
        ]
      }
    });

    await h.run("/resume parked-session --json");

    expect(h.callbacks.restoredTaskTreeReceiptIds).toEqual(["receipt-parked-1"]);
    expect(jsonLines(h.output())).toEqual(expect.arrayContaining([
      {
        resume: {
          ok: true,
          switched: true,
          sessionId: "parked-session",
          loadedSessionId: "parked-session",
          previousSessionId: "current-session",
          turns: 1,
          currentSessionId: "parked-session",
          taskTreeReceipts: 1
        }
      }
    ]));

    const h2 = await createHarness();
    await h2.run("/fork no-receipts --json");
    h2.history.length = 0;
    await h2.run("/resume no-receipts --json");
    expect(h2.callbacks.restoredTaskTreeReceiptIds).toEqual([]);
  });

  it("preserves valid fork, delete confirm, resume, and archive JSON behavior", async () => {
    const h = await createHarness();

    // W1-12: /fork SWITCHES into child-json, so /delete clears the FORKED session's transcript;
    // resuming the original session then switches back and restores the untouched original turns.
    await h.run("/fork child-json --json");
    await h.run("/delete confirm --json");
    expect(h.history).toHaveLength(0);
    expect(h.callbacks.deleted).toBe(1);

    await h.run("/resume current-session --json");
    expect(h.history.map((message) => message.content)).toEqual(["first persistent turn", "first reply"]);
    expect(h.callbacks.resumedTurns).toEqual([1]);

    await h.run("/archive --json");
    expect(h.callbacks.archivedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);

    expect(jsonLines(h.output())).toEqual(expect.arrayContaining([
      expect.objectContaining({
        fork: expect.objectContaining({
          ok: true,
          sessionId: "child-json",
          forkedFrom: "current-session",
          switched: true,
          turns: 1
        })
      }),
      // OMEGA-QA-045 — the delete receipt now names WHAT it removed (the session record and the
      // message count), so a deletion claim can be checked rather than taken on trust.
      {
        delete: {
          ok: true,
          transcriptCleared: true,
          removedMessages: expect.any(Number),
          sessionId: expect.any(String),
          memoryPreserved: true
        }
      },
      {
        resume: {
          ok: true,
          switched: true,
          sessionId: "current-session",
          loadedSessionId: "current-session",
          previousSessionId: "child-json",
          turns: 1,
          currentSessionId: "current-session"
        }
      },
      expect.objectContaining({
        archive: expect.objectContaining({
          turns: 1
        })
      })
    ]));
  });

  it("threads workflow cockpit evidence through fork receipts", async () => {
    const h = await createHarness({ getLastWorkflowReceipt: forkWorkflowReceipt });

    await h.run("/fork branch-workflow --json");

    const receipt = jsonLines(h.output())[0] as {
      fork: {
        ok: boolean;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(receipt.fork).toMatchObject({
      ok: true,
      workflow: {
        summary: "needs setup: next action Inspect /fork --json before claiming forked session readiness.",
        blocker: "needs setup: next action Inspect /fork --json before claiming forked session readiness.",
        last: { available: true }
      }
    });

    const human = await createHarness({ getLastWorkflowReceipt: forkWorkflowReceipt });
    await human.run("/fork branch-human");
    expect(human.output()).toContain("Workflow: needs setup: next action Inspect /fork --json before claiming forked session readiness.");
    expect(human.output()).toContain("inspect=/route last --json");
    expect(human.output()).toContain("control=/route elastic|auto|direct|organism|society");
    expect(human.output()).toContain("Resume with: omega chat --session branch-human");

    await h.run("/fork branch-workflow --json");
    const duplicate = jsonLines(h.output())[1] as {
      fork: {
        ok: boolean;
        reason: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(duplicate.fork).toMatchObject({
      ok: false,
      reason: "session_exists",
      workflow: {
        summary: "needs setup: next action Inspect /fork --json before claiming forked session readiness.",
        blocker: "needs setup: next action Inspect /fork --json before claiming forked session readiness.",
        last: { available: true }
      }
    });
  });

  it("threads workflow cockpit evidence through archive and delete receipts", async () => {
    const archive = await createHarness({ getLastWorkflowReceipt: archiveWorkflowReceipt });

    await archive.run("/archive --json");

    const archiveReceipt = jsonLines(archive.output())[0] as {
      archive: {
        turns: number;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(archiveReceipt.archive).toMatchObject({
      turns: 1,
      workflow: {
        summary: "needs setup: next action Inspect /archive --json before claiming checkpoint readiness.",
        blocker: "needs setup: next action Inspect /archive --json before claiming checkpoint readiness.",
        last: { available: true }
      }
    });

    const archiveHuman = await createHarness({ getLastWorkflowReceipt: archiveWorkflowReceipt });
    await archiveHuman.run("/archive");
    expect(archiveHuman.output()).toContain("Workflow: needs setup: next action Inspect /archive --json before claiming checkpoint readiness.");
    expect(archiveHuman.output()).toContain("inspect=/route last --json");
    expect(archiveHuman.output()).toContain("control=/route elastic|auto|direct|organism|society");

    const del = await createHarness({ getLastWorkflowReceipt: deleteWorkflowReceipt });
    await del.run("/delete confirm --json");

    const deleteReceipt = jsonLines(del.output())[0] as {
      delete: {
        transcriptCleared: boolean;
        workflowCleared: boolean;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(deleteReceipt.delete).toMatchObject({
      transcriptCleared: true,
      workflowCleared: true,
      workflow: {
        summary: "needs setup: next action Inspect /delete --json before claiming deleted transcript readiness.",
        blocker: "needs setup: next action Inspect /delete --json before claiming deleted transcript readiness.",
        last: { available: true }
      }
    });
    expect(del.history).toHaveLength(0);
    expect(del.callbacks.deleted).toBe(1);

    const deleteHuman = await createHarness({ getLastWorkflowReceipt: deleteWorkflowReceipt });
    await deleteHuman.run("/delete confirm");
    expect(deleteHuman.output()).toContain("Prior workflow: needs setup: next action Inspect /delete --json before claiming deleted transcript readiness.");
    expect(deleteHuman.output()).toContain("Workflow receipt cleared for deleted transcript.");
  });

  it("threads prior workflow cockpit evidence through resume receipts", async () => {
    const h = await createHarness({ getLastWorkflowReceipt: resumeWorkflowReceipt });

    await h.run("/fork recovery-json --json");
    h.history.length = 0;
    await h.run("/resume recovery-json --json");

    const resumeReceipt = jsonLines(h.output()).find((entry): entry is {
      resume: {
        ok: boolean;
        workflowCleared: boolean;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    } => entry !== null && typeof entry === "object" && "resume" in entry);
    expect(resumeReceipt?.resume).toMatchObject({
      ok: true,
      workflowCleared: true,
      workflow: {
        summary: "needs setup: next action Inspect /resume --json before claiming resumed session readiness.",
        blocker: "needs setup: next action Inspect /resume --json before claiming resumed session readiness.",
        last: { available: true }
      }
    });

    const human = await createHarness({ getLastWorkflowReceipt: resumeWorkflowReceipt });
    await human.run("/fork recovery-human --json");
    human.history.length = 0;
    await human.run("/resume recovery-human");
    expect(human.output()).toContain("Prior workflow: needs setup: next action Inspect /resume --json before claiming resumed session readiness.");
    // Cell moved by S5 (brief: "Human /compact, /context and resume output: no internal route/mode names
    // (elastic, auto, direct, organism, society, or similar)"); paired RED: compact-plain-screen.test.ts.
    expect(human.output()).toContain("details=/route last --json | change=/route");
    expect(human.output()).not.toContain("control=/route elastic|auto|direct|organism|society");
    expect(human.output()).toContain("Workflow receipt cleared for resumed context.");

    const missing = await createHarness({ getLastWorkflowReceipt: resumeWorkflowReceipt });
    await missing.run("/resume missing-session --json");
    const missingReceipt = jsonLines(missing.output())[0] as {
      resume: {
        ok: boolean;
        reason: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(missingReceipt.resume).toMatchObject({
      ok: false,
      reason: "not_found",
      workflow: {
        summary: "needs setup: next action Inspect /resume --json before claiming resumed session readiness.",
        blocker: "needs setup: next action Inspect /resume --json before claiming resumed session readiness.",
        last: { available: true }
      }
    });
  });

  it("forks from a requested turn without copying later turns", async () => {
    const h = await createHarness(true);
    h.history.push(
      { role: "user", content: "second request" },
      { role: "assistant", content: "second answer" },
      { role: "user", content: "third request" },
      { role: "assistant", content: "third answer" }
    );

    await h.run("/fork branch-at-two 2 --json");

    const forked = (await h.store.list()).find((record) => record.metadata?.chatSessionId === "branch-at-two");
    expect(forked?.metadata?.transcript).toEqual([
      { role: "user", content: "first persistent turn" },
      { role: "assistant", content: "first reply" },
      { role: "user", content: "second request" },
      { role: "assistant", content: "second answer" }
    ]);
    expect(h.history.map((message) => message.content)).toEqual([
      "first persistent turn", "first reply", "second request", "second answer"
    ]);
    expect(jsonLines(h.output())[0]).toMatchObject({
      fork: { ok: true, sessionId: "branch-at-two", turns: 2, switched: true }
    });
  });

  it("emits typed JSON command errors for malformed lifecycle arguments before mutating", async () => {
    for (const line of [
      "/fork a b c --json",
      "/delete confirm extra --json",
      "/delete extra",
      "/resume a b"
    ]) {
      const h = await createHarness(true);
      const before = [...h.history];

      await h.run(line);

      expect(h.history).toEqual(before);
      expect(h.callbacks.deleted).toBe(0);
      expect(h.callbacks.resumedTurns).toEqual([]);
      expect(h.store.creates).toBe(0);
      expect(h.store.updates).toBe(0);

      const error = jsonLines(h.output())[0] as { commandError: Record<string, unknown> };
      const token = line.split(/\s+/, 1)[0] ?? "";
      expect(error.commandError).toMatchObject({
        protocol: "omega-chat-command-error/v0",
        input: line,
        token,
        reason: "invalid-arguments",
        args: line.split(/\s+/).slice(1).join(" "),
        next: {
          help: `/help ${token.slice(1)}`,
          commandsJson: `/commands ${token.slice(1)} --json`
        }
      });
    }
  });

  it("emits typed missing-argument errors for missing resume ids and delete confirmation before mutating", async () => {
    for (const entry of [
      {
        line: "/resume --json",
        token: "/resume",
        args: "--json",
        detail: "missing session id",
        valid: ["/resume <session-id>", "/resume <session-id> --json"],
        examples: ["/resume current-session --json"]
      },
      {
        line: "/delete --json",
        token: "/delete",
        args: "--json",
        detail: "missing confirmation",
        valid: ["/delete confirm", "/delete confirm --json"],
        examples: ["/delete confirm --json"]
      }
    ]) {
      const h = await createHarness();
      const before = [...h.history];

      await h.run(entry.line);

      expect(h.history).toEqual(before);
      expect(h.callbacks.deleted).toBe(0);
      expect(h.callbacks.resumedTurns).toEqual([]);
      expect(h.store.creates).toBe(0);
      expect(h.store.updates).toBe(0);
      expect(jsonLines(h.output())[0]).toEqual({
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: entry.line,
          token: entry.token,
          reason: "missing-arguments",
          args: entry.args,
          detail: entry.detail,
          valid: entry.valid,
          examples: entry.examples,
          next: {
            help: `/help ${entry.token.slice(1)}`,
            commandsJson: `/commands ${entry.token.slice(1)} --json`
          }
        })
      });
    }
  });

  it("uses global JSON mode and human guidance for missing lifecycle required values", async () => {
    const global = await createHarness(true);
    await global.run("/resume");
    expect(jsonLines(global.output())[0]).toEqual({
      commandError: expect.objectContaining({
        input: "/resume",
        token: "/resume",
        reason: "missing-arguments",
        detail: "missing session id"
      })
    });

    const picker = await createHarness();
    await picker.run("/continue");
    expect(picker.output()).toContain("Resume a saved session");
    expect(picker.output()).toContain("/resume 1");
    expect(picker.output()).toContain("(current)");
    expect(picker.store.creates).toBe(0);

    const resumePicker = await createHarness();
    await resumePicker.run("/resume");
    expect(resumePicker.output()).toContain("Resume a saved session");
    expect(resumePicker.output()).toContain("current-session");
    expect(resumePicker.store.creates).toBe(0);
    expect(resumePicker.callbacks.resumedTurns).toEqual([]);

    const human = await createHarness();
    await human.run("/delete");
    expect(human.output()).toContain("Command not run: /delete missing confirmation.");
    expect(human.output()).toContain("Valid: /delete confirm | /delete confirm --json");
    expect(human.output()).toContain("Search: /help delete");
    expect(human.store.creates).toBe(0);
    expect(human.store.updates).toBe(0);
  });

  it("emits clear human errors for malformed lifecycle arguments when JSON is inactive", async () => {
    const h = await createHarness();

    await h.run("/resume a b");

    expect(h.output()).toContain("Command not run: /resume arguments are invalid.");
    expect(h.output()).toContain("Extra arguments: a b");
    expect(h.output()).toContain("Try: /resume <session-id> --json");
    expect(h.output()).toContain("Search: /help resume");
    expect(h.store.creates).toBe(0);
    expect(h.store.updates).toBe(0);
  });
});

function transcript(history: readonly Message[]): Array<{ readonly role: string; readonly content: string }> {
  return history
    .filter((message): message is Message & { content: string } => typeof message.content === "string")
    .map((message) => ({ role: message.role, content: message.content }));
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "history recovery integration work",
      signalCount: 3,
      signals: ["history", "transcript", "recovery"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-history",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /history --json before claiming transcript recovery readiness."]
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

function exportWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "export handoff integration work",
      signalCount: 3,
      signals: ["export", "transcript", "handoff"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-export",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /export --json before claiming transcript export readiness."]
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

function forkWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "fork recovery integration work",
      signalCount: 3,
      signals: ["fork", "sessions", "handoff"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-fork",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /fork --json before claiming forked session readiness."]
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

function archiveWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "archive checkpoint integration work",
      signalCount: 3,
      signals: ["archive", "checkpoint", "handoff"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-archive",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /archive --json before claiming checkpoint readiness."]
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

function deleteWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "delete transcript integration work",
      signalCount: 3,
      signals: ["delete", "transcript", "safety"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-delete",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /delete --json before claiming deleted transcript readiness."]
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

function resumeWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "resume recovery integration work",
      signalCount: 3,
      signals: ["resume", "sessions", "recovery"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-resume",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /resume --json before claiming resumed session readiness."]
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

function jsonLines(output: string): unknown[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}

describe("orderedChatSessionIds (session picker order)", () => {
  function rec(id: string, projectId: string, createdAt: string): DurableRunRecord {
    return {
      id: `rec-${id}`,
      agent: AGENT,
      input: { input: "", sessionId: id, workspaceId: projectId },
      status: "running",
      sessionId: id,
      traceId: `trace-${id}`,
      createdAt,
      updatedAt: createdAt,
      checkpoints: [],
      metadata: { [CHAT_SESSION_METADATA_KEY]: id, [CHAT_TRANSCRIPT_METADATA_KEY]: [], projectId }
    } as DurableRunRecord;
  }
  it("returns project chat sessions newest-first and excludes other projects", () => {
    const ids = orderedChatSessionIds([
      rec("a", "project-a", "2026-06-20T00:00:00.000Z"),
      rec("c", "project-a", "2026-06-22T00:00:00.000Z"),
      rec("b", "project-a", "2026-06-21T00:00:00.000Z"),
      rec("x", "project-b", "2026-06-23T00:00:00.000Z")
    ], "project-a");
    expect(ids).toEqual(["c", "b", "a"]);
  });
});

describe("/resume by index (session picker)", () => {
  it("resolves /resume <n> to the nth-newest session id", async () => {
    const h = await createHarness();
    await h.run("/resume 1 --json");
    expect(h.output()).toContain("\"loadedSessionId\":\"current-session\"");
    expect(h.callbacks.resumedTurns.length).toBe(1);
  });
  it("rejects an out-of-range index with index_out_of_range and does not resume", async () => {
    const h = await createHarness();
    await h.run("/resume 99 --json");
    expect(h.output()).toContain("\"reason\":\"index_out_of_range\"");
    expect(h.output()).toContain("\"available\":1");
    expect(h.callbacks.resumedTurns.length).toBe(0);
  });
});

describe("/resume restores the persisted session title (QA #9)", () => {
  it("applies and re-persists the loaded session's title, and reports it in the receipt", async () => {
    const store = new InMemoryDurableRunStore();
    const current = await store.create({
      agent: AGENT,
      input: { input: "", sessionId: "current-session", workspaceId: "project-a" },
      metadata: { [CHAT_SESSION_METADATA_KEY]: "current-session", [CHAT_TRANSCRIPT_METADATA_KEY]: [], projectId: "project-a" }
    });
    await store.create({
      agent: AGENT,
      input: { input: "", sessionId: "titled-session", workspaceId: "project-a" },
      metadata: {
        [CHAT_SESSION_METADATA_KEY]: "titled-session",
        [CHAT_TRANSCRIPT_METADATA_KEY]: [
          { role: "user", content: "hello" },
          { role: "assistant", content: "hi" }
        ],
        projectId: "project-a",
        sessionTitle: "Fix payment bug"
      }
    });
    const history: Message[] = [];
    const chunks: string[] = [];
    const appliedTitles: Array<string | undefined> = [];
    const commands = createSessionLifecycleSlashCommands({
      io: { stdout: { write: (value: string) => { chunks.push(value); return true; } } },
      json: false,
      sessionStore: store,
      agent: AGENT,
      sessionId: "current-session",
      projectId: "project-a",
      workspaceRoot: "/workspace",
      sessionRecordId: current.id,
      history,
      afterArchive: async () => {},
      afterDelete: async () => {},
      afterResume: async () => {},
      applySessionTitle: (title) => { appliedTitles.push(title); }
    });
    const resume = commands.find((command) => command.name === "/resume")!;

    await resume.run("/resume titled-session --json", {} as never);

    expect(appliedTitles).toEqual(["Fix payment bug"]);
    const receipt = JSON.parse(chunks.join("").split("\n").find((line) => line.startsWith("{"))!) as {
      resume: { ok: boolean; switched?: boolean; sessionId?: string; title?: string };
    };
    expect(receipt.resume).toMatchObject({
      ok: true,
      switched: true,
      sessionId: "titled-session",
      title: "Fix payment bug"
    });
    // W1-12: the resume SWITCHED into titled-session (which keeps its own title); the previous
    // session's record is left untouched — no identity fork, no title bleed-over.
    const records = await store.list();
    const previousRecord = records.find((record) => record.id === current.id)!;
    expect(previousRecord.metadata?.sessionTitle).toBeUndefined();
    const titledRecord = records.find((record) => record.metadata?.chatSessionId === "titled-session")!;
    expect(titledRecord.metadata?.sessionTitle).toBe("Fix payment bug");
  });
});

describe("/history --all (W2-09 cross-session search)", () => {
  async function seedParkedSession(h: Awaited<ReturnType<typeof createHarness>>): Promise<void> {
    await h.store.create({
      agent: AGENT,
      input: { input: "", sessionId: "parked-session", workspaceId: "project-a" },
      metadata: {
        [CHAT_SESSION_METADATA_KEY]: "parked-session",
        [CHAT_TRANSCRIPT_METADATA_KEY]: [
          { role: "user", content: "please refactor the tokenizer in the parser module" },
          { role: "assistant", content: "parser refactor landed with tests" }
        ],
        projectId: "project-a",
        sessionTitle: "Parser refactor",
        backgroundArtifacts: [{ id: "artifact-7", mergeReceipts: [{ id: "merge-3" }] }],
        taskTreeReceipts: [{ id: "task-tree-turn-1-run-x-result-0" }]
      }
    });
    h.store.resetCounts();
  }

  it("searches EVERY saved session and returns hits with snippets and durable refs (JSON)", async () => {
    const h = await createHarness();
    await seedParkedSession(h);

    await h.run("/history --all parser --json");

    expect(h.store.updates).toBe(0); // read-only surface
    const receipt = jsonLines(h.output())[0] as { history: Record<string, unknown> };
    expect(receipt.history).toMatchObject({
      protocol: "omega-chat-history-all/v1",
      command: "/history --all",
      ok: true,
      mode: "all-sessions",
      query: "parser",
      currentSessionId: "current-session",
      projectId: "project-a",
      sessionsSearched: 2,
      sessionsMatched: 1,
      truncated: false,
      safety: { modelTurn: false, writes: false }
    });
    const hits = receipt.history.hits as ReadonlyArray<Record<string, unknown>>;
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      sessionId: "parked-session",
      title: "Parser refactor",
      current: false,
      refs: {
        taskTreeReceiptIds: ["task-tree-turn-1-run-x-result-0"],
        artifactIds: ["artifact-7"],
        mergeReceiptIds: ["merge-3"],
        workflowReceipt: false
      }
    });
    const matches = hits[0]!.matches as ReadonlyArray<Record<string, unknown>>;
    expect(matches.some((match) => match.field === "title")).toBe(true);
    expect(matches.some((match) => match.field === "content" && String(match.snippet).includes("tokenizer"))).toBe(true);
  });

  it("renders human hits with the session line, refs and resume guidance", async () => {
    const h = await createHarness();
    await seedParkedSession(h);

    await h.run("/history --all tokenizer");

    const out = h.output();
    expect(out).toContain("session search: 1 session(s) match \"tokenizer\" (2 searched).");
    expect(out).toContain("parked-session");
    expect(out).toContain("refs: 1 task-tree receipt(s) · 1 artifact(s) · 1 merge receipt(s)");
    expect(out).toContain("Next: /resume <session-id> | /history --all <query> --json");
  });

  it("reports an honest empty result and requires a query", async () => {
    const h = await createHarness();
    await h.run("/history --all zzz-not-present");
    expect(h.output()).toContain("session search: no sessions match \"zzz-not-present\" (1 searched).");

    const missing = await createHarness();
    await missing.run("/history --all --json");
    expect(jsonLines(missing.output())[0]).toEqual({
      commandError: expect.objectContaining({
        token: "/history",
        reason: "missing-arguments",
        detail: "missing search query for --all"
      })
    });
  });

  it("searches every project through the session index, as the full scan does", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-history-all-"));
    try {
      const store = new ChatSessionStoreV2(path.join(dir, ".omega", "chat-sessions.json"));
      const records: DurableRunRecord[] = [];
      for (const [sessionId, projectId] of [["here-session", "project-a"], ["there-session", "project-b"]] as const) {
        records.push(await store.create({
          agent: AGENT,
          input: { input: "", sessionId, workspaceId: projectId },
          metadata: {
            [CHAT_SESSION_METADATA_KEY]: sessionId,
            [CHAT_TRANSCRIPT_METADATA_KEY]: [{ role: "user", content: "please fix the tokenizer" }],
            projectId
          }
        }));
      }
      const chunks: string[] = [];
      const history = createSessionLifecycleSlashCommands({
        io: { stdout: { write: (value: string) => { chunks.push(value); return true; } } },
        json: false,
        sessionStore: store,
        agent: AGENT,
        sessionId: "here-session",
        projectId: "project-a",
        workspaceRoot: dir,
        sessionRecordId: records[0]!.id,
        history: [],
        afterArchive: async () => {},
        afterDelete: async () => {},
        afterResume: async () => {}
      }).find((command) => command.name === "/history")!;

      await history.run("/history --all tokenizer --json", {} as never);

      const receipt = JSON.parse(chunks.join("").split("\n").find((line) => line.startsWith("{"))!) as {
        history: { sessionsSearched: number; hits: ReadonlyArray<{ sessionId: string }> };
      };
      expect(receipt.history.hits.map((hit) => hit.sessionId).sort()).toEqual(["here-session", "there-session"]);
      expect(receipt.history.sessionsSearched).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("marks the post-switch live session current after /resume (session-identity truth)", async () => {
    const h = await createHarness();
    await seedParkedSession(h);

    await h.run("/resume parked-session --json");
    await h.run("/history --all parser --json");

    const receipts = jsonLines(h.output());
    const all = receipts.find((line) => (line as { history?: { mode?: string } }).history?.mode === "all-sessions") as {
      history: { currentSessionId: string; hits: ReadonlyArray<Record<string, unknown>> };
    };
    expect(all.history.currentSessionId).toBe("parked-session");
    expect(all.history.hits[0]).toMatchObject({ sessionId: "parked-session", current: true });
  });
});

describe("/offload — session handoff to the personal service", () => {
  const T0 = 1_750_000_000_000;
  async function offloadStore(): Promise<SessionHandoffStore> {
    const home = await mkdtemp(path.join(tmpdir(), "omega-offload-home-"));
    return memorySessionHandoffStore({ env: { ...process.env, OMEGA_HOME: home }, now: () => new Date(T0) });
  }

  it("pushes the current session as a pending, artifact-only handoff", async () => {
    const store = await offloadStore();
    const h = await createHarness({ handoffStore: store, globalJson: true });
    await h.run("/offload fix the failing parser test --json");

    const receipt = jsonLines(h.output())[0] as { offload: Record<string, unknown> };
    expect(receipt.offload).toMatchObject({
      ok: true,
      sessionId: "current-session",
      target: "daemon",
      status: "pending",
      artifactOnly: true,
      saved: false
    });
    expect(store.load().records[0]).toMatchObject({
      instruction: "fix the failing parser test",
      status: "pending",
      artifactOnly: true,
      sessionId: "current-session"
    });
  });

  it("bare /offload previews the last user turn and enqueues NOTHING until /offload confirm", async () => {
    // Was: a bare `/offload` immediately pushed the last instruction to the unattended daemon queue
    // ("⇢ offloaded … pending run 5cc405e6 (saved)") — a curious bare command enqueued real work.
    const store = await offloadStore();
    const h = await createHarness({ handoffStore: store });
    await h.run("/offload");
    expect(store.load().records).toHaveLength(0);
    expect(h.output()).toContain("Command not run");
    expect(h.output()).toContain("first persistent turn");
    expect(h.output()).toContain("/offload confirm");

    await h.run("/offload confirm");
    expect(store.load().records).toHaveLength(1);
    expect(store.load().records[0]!.instruction).toBe("first persistent turn");
  });

  it("/offload confirm pushes the text the preview showed — never a message sent after it", async () => {
    const store = await offloadStore();
    const h = await createHarness({ handoffStore: store });
    await h.run("/offload");
    expect(h.output()).toContain("first persistent turn");
    // The user keeps chatting before confirming: the preview no longer describes what would be pushed.
    h.history.push({ role: "user", content: "delete the staging database" }, { role: "assistant", content: "ok" });
    await h.run("/offload confirm");
    expect(store.load().records).toHaveLength(0);
    expect(h.output()).toContain("your last message changed since the /offload preview");
    expect(h.output()).toContain("delete the staging database");
    // Confirming the FRESH preview pushes exactly that text, and the receipt repeats it.
    await h.run("/offload confirm");
    expect(store.load().records).toHaveLength(1);
    expect(store.load().records[0]!.instruction).toBe("delete the staging database");
    expect(h.output()).toContain('task: "delete the staging database"');
  });

  it("bare /offload --json is a machine-readable confirmation request, not a push", async () => {
    const store = await offloadStore();
    const h = await createHarness({ handoffStore: store, globalJson: true });
    await h.run("/offload --json");
    expect(store.load().records).toHaveLength(0);
    expect(jsonLines(h.output())[0]).toMatchObject({
      offloadConfirm: { ok: false, reason: "confirm-required", instruction: "first persistent turn", next: ["/offload confirm", "/offload <task>"] }
    });
  });

  it("accepts --target hosted and refuses an unknown target", async () => {
    const store = await offloadStore();
    const ok = await createHarness({ handoffStore: store, globalJson: true });
    await ok.run("/offload do it --target hosted --json");
    expect((jsonLines(ok.output())[0] as { offload: { target: string } }).offload.target).toBe("hosted");

    const bad = await createHarness({ handoffStore: store, globalJson: true });
    await bad.run("/offload do it --target moon --json");
    expect(jsonLines(bad.output())[0]).toMatchObject({ commandError: { token: "/offload", reason: "bad-target" } });
    expect(store.load().records).toHaveLength(1); // the bad target did not enqueue
  });

  it("lists queued handoffs and reviews a completed one as an artifact (never a direct merge)", async () => {
    const store = await offloadStore();
    const h = await createHarness({ handoffStore: store, globalJson: true });
    await h.run("/offload task --json");
    await h.run("/offload list --json");
    const list = jsonLines(h.output()).find((line) => (line as { offloadList?: unknown }).offloadList !== undefined) as {
      offloadList: { count: number; chainOk: boolean };
    };
    expect(list.offloadList).toMatchObject({ count: 1, chainOk: true });

    // The daemon completes it; review shows the return-channel artifact.
    await drainPendingSessionHandoffs({
      store,
      now: T0,
      fire: async () => ({ status: "completed", runId: "run-7", artifact: { runId: "run-7" } })
    });
    const r = await createHarness({ handoffStore: store, globalJson: true });
    await r.run("/offload review --json");
    const review = jsonLines(r.output()).find((line) => (line as { offloadReview?: unknown }).offloadReview !== undefined) as {
      offloadReview: { ok: boolean; status: string; runId: string; artifactOnly: boolean; review: Record<string, unknown> };
    };
    expect(review.offloadReview).toMatchObject({ ok: true, status: "completed", runId: "run-7", artifactOnly: true });
    expect(review.offloadReview.review).toMatchObject({ mergeRequired: true });
  });

  it("/offload says that this version has no runner, that the task stays queued, and how to run it now (f0004)", async () => {
    // / f0004: with no runner armed, /offload must never tell users to start the
    // non-shipped `omega personal` daemon, or name `omega worker`, which drains another queue.
    const store = await offloadStore();
    const h = await createHarness({ handoffStore: store, runnerArmed: () => false });
    const plain = "This version of Omega has no runner for this queue: the task stays queued and nothing runs it.";
    const runNow = 'omega run --spec <file> --input "<task>"';
    for (const line of ["/offload finish migrating the scheduler tests", "/cloud finish migrating the scheduler tests", "/offload confirm"]) {
      const reply = await createHarness({ handoffStore: await offloadStore(), runnerArmed: () => false });
      await reply.run(line);
      expect(reply.output(), line).toContain("queued, not started: ");
      expect(reply.output(), line).toContain(plain);
      expect(reply.output(), line).toContain(runNow);
      expect(reply.output(), line).not.toMatch(/armed|omega worker/u);
    }
    const preview = await createHarness({ handoffStore: await offloadStore(), runnerArmed: () => false });
    await preview.run("/offload");
    expect(preview.output()).toContain("This version of Omega has no runner for this queue: the task would stay queued");

    await h.run("/offload finish migrating the scheduler tests");
    await h.run("/offload review");
    const text = h.output();
    expect(text).not.toContain("still running");
    expect(text).not.toContain("omega personal");
    expect(text).not.toContain("omega worker");
    expect(text).toContain(`pending: not started. ${plain}`);
    await h.run("/offload list");
    const listOut = h.output();
    expect(listOut).not.toContain("omega personal");
    expect(listOut).toContain("runner: none. This version of Omega has no runner for this queue: pending tasks stay queued");
    expect(listOut).not.toContain("omega worker");

    const json = await createHarness({ handoffStore: store, runnerArmed: () => false });
    await json.run("/offload another task --json");
    const pushReceipt = jsonLines(json.output())[0] as { offload: { runner: string; recordOnly: boolean; next: string[] } };
    expect(pushReceipt.offload.runner).toBe("not-armed");
    expect(pushReceipt.offload.recordOnly).toBe(true);
    expect(pushReceipt.offload.next).not.toContain("omega personal");
    expect(pushReceipt.offload.next).toContain(runNow);
    expect(pushReceipt.offload.next).not.toContain("omega worker --watch");

    await json.run("/offload review --json");
    expect(jsonLines(json.output())[1]).toMatchObject({ offloadReview: { ok: true, status: "pending", runner: "not-armed" } });

    const armed = await createHarness({ handoffStore: store, runnerArmed: () => true });
    await armed.run("/offload review");
    expect(armed.output()).toContain("pending: not started yet — the runner is armed and picks it up on its next tick");
  });

  it("/offload review tells a dispatched run from a stale one by the runner heartbeat", async () => {
    const store = await offloadStore();
    const h = await createHarness({ handoffStore: store, runnerArmed: () => true });
    await h.run("/offload do the thing");
    const id = store.load().records[0]!.id;
    store.patch(id, { status: "dispatched", dispatchedAt: new Date(T0).toISOString() });
    await h.run("/offload review");
    expect(h.output()).toContain("dispatched: the runner took it and is working on it");

    const stale = await createHarness({ handoffStore: store, runnerArmed: () => false });
    await stale.run("/offload review");
    expect(stale.output()).toContain("dispatched, but no runner is armed now");
    expect(stale.output()).not.toContain("still running");

    store.patch(id, { status: "completed", settledAt: new Date(T0).toISOString(), runId: "run-9" });
    const settled = await createHarness({ handoffStore: store, runnerArmed: () => false });
    await settled.run("/offload review");
    expect(settled.output()).toContain("completed (run run-9), with no artifact to review");
  });

  it("/offload list and review show a waiting retry, and warn when a failed run may have started", async () => {
    const store = await offloadStore();
    const h = await createHarness({ handoffStore: store, runnerArmed: () => true });
    await h.run("/offload fix the parser");
    await drainPendingSessionHandoffs({
      store,
      now: T0,
      fire: async () => ({ status: "failed", attemptState: "not-started", detail: "worker unreachable" })
    });
    const retryAt = new Date(T0 + 1_000).toISOString();
    await h.run("/offload list");
    expect(h.output()).toContain(`did not start, retrying after ${retryAt}: worker unreachable`);
    await h.run("/offload review");
    expect(h.output()).toContain("pending: attempt 1 did not start: worker unreachable");
    expect(h.output()).toContain(`the runner tries it again after ${retryAt}.`);
    const unarmed = await createHarness({ handoffStore: store, runnerArmed: () => false });
    await unarmed.run("/offload review");
    expect(unarmed.output()).toContain("This version of Omega has no runner for this queue, so nothing retries it. To run it now: omega run --spec");
    await unarmed.run("/offload review --json");
    expect(jsonLines(unarmed.output()).at(-1)).toMatchObject({
      offloadReview: { status: "pending", attempt: { count: 1, state: "not-started", retryAt, detail: "worker unreachable" } }
    });

    await drainPendingSessionHandoffs({ store, now: T0 + 1_000, fire: async () => { throw new Error("connection dropped"); } });
    const unknown = await createHarness({ handoffStore: store, runnerArmed: () => true });
    await unknown.run("/offload list");
    expect(unknown.output()).toContain("failed (may have started): connection dropped");
    await unknown.run("/offload review");
    expect(unknown.output()).toContain("it may have started, so it was not retried — check for work it left behind before you re-run: /offload fix the parser");
  });
});
