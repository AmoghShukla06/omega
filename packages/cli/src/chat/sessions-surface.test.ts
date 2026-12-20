import { describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  type AgentSpec
} from "@omega/core";
import { createSessionsSlashCommand } from "./sessions-surface.js";
import { formatSessionListEverywhere, persistSessionTitle, resolveSessionRecord } from "./session-controls.js";
import { createDefaultChatOperatorState } from "./operator-state.js";
import { createTerminalPreferenceSlashCommands } from "./terminal-preferences-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "test",
  model: "fixture",
  sandbox: { mode: "none" }
};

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

describe("sessions surface", () => {
  it("formats saved sessions from multiple projects grouped by folder", () => {
    const text = formatSessionListEverywhere([
      {
        id: "tuesday-chat",
        turns: 2,
        createdAt: "2026-12-19T10:00:00.000Z",
        updatedAt: "2026-12-19T11:00:00.000Z",
        current: false,
        projectId: "api",
        workspaceRoot: "/work/api"
      },
      {
        id: "current-chat",
        turns: 1,
        createdAt: "2026-12-20T10:00:00.000Z",
        updatedAt: "2026-12-20T10:05:00.000Z",
        current: true,
        projectId: "web",
        workspaceRoot: "/work/web"
      }
    ], true);
    const parsed = JSON.parse(text) as { protocol: string; count: number; sessions: Array<{ id: string; project: string; folder: string }> };
    expect(parsed.protocol).toBe("omega-chat-sessions-everywhere/v0");
    expect(parsed.count).toBe(2);
    expect(parsed.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "tuesday-chat", project: "api", folder: "/work/api" }),
      expect.objectContaining({ id: "current-chat", project: "web", folder: "/work/web" })
    ]));
  });

  it("renders a picker-style JSON receipt without a model turn", async () => {
    const store = new InMemoryDurableRunStore();
    await seedSession(store, "current-session", "project-a", 2);
    await seedSession(store, "older-session", "project-a", 1);
    await seedSession(store, "other-project", "project-b", 1);
    const out = capture();
    const command = createSessionsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      projectId: "project-a",
      sessionId: "current-session",
      listSessions: () => store.list()
    });

    await command.run("/sessions --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      protocol: string;
      project: string;
      currentSessionId: string;
      picker: {
        title: string;
        count: number;
        safety: { modelTurn: boolean; writes: boolean; readsSecrets: boolean; shell: boolean };
        actions: { resume: string; fork: string; export: string; handoff: string };
      };
      sessions: Array<{ id: string; turns: number; current: boolean }>;
	      next: { resume: string; slashResume: string; terminalResume: string; fork: string; export: string; handoff: string };
    };

    expect(parsed.protocol).toBe("omega-chat-sessions/v0");
    expect(parsed.project).toBe("project-a");
    expect(parsed.currentSessionId).toBe("current-session");
    expect(parsed.picker).toEqual({
      title: "Session picker",
      currentSessionId: "current-session",
      count: 2,
      safety: {
        modelTurn: false,
        writes: false,
        readsSecrets: false,
        shell: false
      },
      actions: {
        resume: "/resume <session-id> --json",
        fork: "/fork <new-session-id> --json",
        export: "/export --json",
        handoff: "/handoff --json"
      }
    });
    expect(parsed.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "current-session", turns: 2, current: true }),
      expect.objectContaining({ id: "older-session", turns: 1, current: false })
    ]));
    expect(parsed.sessions.some((session) => session.id === "other-project")).toBe(false);
	    expect(parsed.next).toEqual(expect.objectContaining({
	      resume: "omega chat --session <id>",
	      slashResume: "/resume <session-id> --json",
	      terminalResume: "omega chat --session <id>",
      fork: "/fork <new-session-id> --json",
      export: "/export --json",
      handoff: "/handoff --json"
    }));
  });

  it("renders a human session picker with direct actions", async () => {
    const store = new InMemoryDurableRunStore();
    await seedSession(store, "current-session", "project-a", 1);
    await seedSession(store, "handoff-session", "project-a", 3);
    const out = capture();
    const command = createSessionsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      projectId: "project-a",
      sessionId: "current-session",
      listSessions: () => store.list()
    });

    await command.run("/sessions", undefined as never);

    const text = out.text();
    // Premium numbered list: section rule, current marked, both sessions listed, footer actions
    expect(text).toContain("── sessions");
    expect(text).toContain("current-session");
    expect(text).toContain("current");
    expect(text).toContain("handoff-session");
    expect(text).toMatch(/\n\s+\d+ . (current-session|handoff-session)/); // numbered rows
    expect(text).toContain("/resume <n>");
    expect(text).toContain("/fork <name>");
  });

  it("threads workflow cockpit evidence through session picker receipts", async () => {
    const store = new InMemoryDurableRunStore();
    await seedSession(store, "current-session", "project-a", 1);
    await seedSession(store, "handoff-session", "project-a", 3);
    const out = capture();
    const command = createSessionsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      projectId: "project-a",
      sessionId: "current-session",
      listSessions: () => store.list(),
      getLastWorkflowReceipt: sessionsWorkflowReceipt
    });

    await command.run("/sessions --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      workflow: { summary: string; blocker?: string; last: { available: boolean } };
      picker: { safety: { modelTurn: boolean; writes: boolean } };
    };
    expect(parsed).toMatchObject({
      workflow: {
        summary: "needs setup: next action Inspect /sessions --json before claiming session recovery readiness.",
        blocker: "needs setup: next action Inspect /sessions --json before claiming session recovery readiness.",
        last: { available: true }
      },
      picker: { safety: { modelTurn: false, writes: false } }
    });

    const humanOut = capture();
    const humanCommand = createSessionsSlashCommand({
      io: { stdout: humanOut.stdout },
      json: false,
      projectId: "project-a",
      sessionId: "current-session",
      listSessions: () => store.list(),
      getLastWorkflowReceipt: sessionsWorkflowReceipt
    });

    await humanCommand.run("/sessions", undefined as never);

    expect(humanOut.text()).toContain("workflow needs setup: next action Inspect /sessions --json before claiming session recovery readiness.");
    expect(humanOut.text()).toContain("inspect=/route last --json");
    expect(humanOut.text()).toContain("control=/route elastic|auto|direct|organism|society");

    const emptyOut = capture();
    const emptyCommand = createSessionsSlashCommand({
      io: { stdout: emptyOut.stdout },
      json: false,
      projectId: "project-a",
      sessionId: "current-session",
      listSessions: async () => [],
      getLastWorkflowReceipt: sessionsWorkflowReceipt
    });

    await emptyCommand.run("/sessions", undefined as never);

    expect(emptyOut.text()).toContain("no resumable sessions in this project yet");
    expect(emptyOut.text()).toContain("workflow needs setup: next action Inspect /sessions --json before claiming session recovery readiness.");
  });

  it("caps the human list at 20 with an --all hint, and --all lifts the cap (QA #18)", async () => {
    const store = new InMemoryDurableRunStore();
    for (let i = 1; i <= 25; i += 1) {
      await seedSession(store, `sess-${String(i).padStart(2, "0")}`, "project-a", 1);
    }
    const capped = capture();
    const command = createSessionsSlashCommand({
      io: { stdout: capped.stdout },
      json: false,
      projectId: "project-a",
      sessionId: "sess-01",
      listSessions: () => store.list()
    });

    await command.run("/sessions", undefined as never);
    expect(capped.text()).toContain("sessions · 25");
    expect(capped.text()).toContain("showing 20 of 25 — /sessions --all shows the full list");
    expect((capped.text().match(/sess-\d{2}/g) ?? []).length).toBe(20);

    const full = capture();
    const fullCommand = createSessionsSlashCommand({
      io: { stdout: full.stdout },
      json: false,
      projectId: "project-a",
      sessionId: "sess-01",
      listSessions: () => store.list()
    });
    await fullCommand.run("/sessions --all", undefined as never);
    expect(full.text()).not.toContain("showing 20 of 25");
    expect((full.text().match(/sess-\d{2}/g) ?? []).length).toBe(25);
  });

  it("previews and applies /sessions prune without touching the current session", async () => {
    const store = new InMemoryDurableRunStore();
    await seedSession(store, "current-session", "project-a", 1);
    await seedSession(store, "older-session", "project-a", 1);
    const removed: string[] = [];
    const maintenanceStore = store as InMemoryDurableRunStore & {
      removeSessionRecords(ids: readonly string[]): Promise<number>;
    };
    maintenanceStore.removeSessionRecords = async (ids) => {
      removed.push(...ids);
      return ids.length;
    };
    const env = { OMEGA_CHAT_SESSION_MAX_BYTES: "1" };
    const previewOut = capture();
    const preview = createSessionsSlashCommand({
      io: { stdout: previewOut.stdout },
      json: false,
      projectId: "project-a",
      sessionId: "current-session",
      listSessions: () => store.list(),
      sessionStore: maintenanceStore,
      env
    });

    await preview.run("/sessions prune --dry-run", undefined as never);

    expect(previewOut.text()).toContain("Session retention preview: 1 candidate");
    expect(previewOut.text()).toContain("Nothing changed");
    expect(removed).toEqual([]);

    const appliedOut = capture();
    const applied = createSessionsSlashCommand({
      io: { stdout: appliedOut.stdout },
      json: false,
      projectId: "project-a",
      sessionId: "current-session",
      listSessions: () => store.list(),
      sessionStore: maintenanceStore,
      env
    });
    await applied.run("/sessions prune", undefined as never);

    expect(appliedOut.text()).toContain("Removed 1 session record");
    expect(removed).toEqual([expect.any(String)]);
    expect(removed).not.toContain("current-session");
  });

  it("shows a /title set in a previous process (QA #9 acceptance: set -> new process -> /sessions)", async () => {
    const store = new InMemoryDurableRunStore();
    // "Process 1": resolve the session record and set a title through the real /title command,
    // persisting through the same seam the chat composition wires up.
    const record = await resolveSessionRecord(store, AGENT, "titled-session", "project-a");
    const state = createDefaultChatOperatorState();
    const titleCommands = createTerminalPreferenceSlashCommands({
      io: { stdout: { write: () => true } },
      json: false,
      rich: true,
      state,
      persistTitle: (title) => persistSessionTitle(store, record.id, title)
    });
    const titleCommand = titleCommands.find((candidate) => candidate.name === "/title")!;
    await titleCommand.run("/title Fix payment bug", undefined as never);
    expect(state.title).toBe("Fix payment bug");

    // "Process 2": only the store survives a restart; a fresh /sessions must show the title.
    const out = capture();
    const sessions = createSessionsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      projectId: "project-a",
      sessionId: "another-session",
      listSessions: () => store.list()
    });
    await sessions.run("/sessions", undefined as never);
    expect(out.text()).toContain("titled-session");
    expect(out.text()).toContain("Fix payment bug");

    // And the JSON receipt carries it as data (additive field).
    const jsonOut = capture();
    const jsonSessions = createSessionsSlashCommand({
      io: { stdout: jsonOut.stdout },
      json: false,
      projectId: "project-a",
      sessionId: "another-session",
      listSessions: () => store.list()
    });
    await jsonSessions.run("/sessions --json", undefined as never);
    const parsed = JSON.parse(jsonOut.text()) as { sessions: Array<{ id: string; title?: string }> };
    expect(parsed.sessions.find((row) => row.id === "titled-session")?.title).toBe("Fix payment bug");
  });
});

async function seedSession(
  store: InMemoryDurableRunStore,
  sessionId: string,
  projectId: string,
  userTurns: number
): Promise<void> {
  const transcript = Array.from({ length: userTurns }, (_, index) => [
    { role: "user", content: `ask ${index}` },
    { role: "assistant", content: `reply ${index}` }
  ]).flat();
  await store.create({
    agent: AGENT,
    input: { input: "", sessionId, workspaceId: projectId },
    metadata: {
      chatSessionId: sessionId,
      transcript,
      projectId
    }
  });
}

function sessionsWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "session recovery integration work",
      signalCount: 3,
      signals: ["sessions", "resume", "handoff"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-sessions",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /sessions --json before claiming session recovery readiness."]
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
