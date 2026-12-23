import type { ToolDefinition } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createChatHealthRuntime } from "./health-runtime.js";
import type { ChatRealtimeStatus } from "./realtime-status.js";
import type { ChatSessionRealtimeAttachment } from "./session-controls.js";

const readonlyTool: ToolDefinition = {
  name: "file_read",
  description: "Read a file",
  inputSchema: {},
  annotations: { readOnly: true, risk: "low" },
  execute: () => ({ ok: true })
};

const mcpTool: ToolDefinition = {
  name: "mcp.search",
  description: "Search remote docs",
  inputSchema: {},
  annotations: { readOnly: false, risk: "medium" },
  execute: () => ({ ok: true })
};

const realtimeAttachment: ChatSessionRealtimeAttachment = {
  sessionId: "rt-1",
  serverUrl: "http://127.0.0.1:8787",
  attachedAt: "2026-06-19T00:00:00.000Z",
  source: "operator"
};

const realtimeStatus: ChatRealtimeStatus = {
  json: false,
  workspaceRoot: "/work/project",
  projectId: "project",
  chatSessionId: "chat-1",
  agentId: "omega-chat",
  model: "fixture-model",
  providerId: "fixture-provider",
  statePath: "/work/project/.omega/personal-process.json",
  serverUrl: "http://127.0.0.1:8787",
  serverSource: "attachment",
  attachment: realtimeAttachment,
  timeoutMs: 10_000,
  live: { requested: false },
  notificationReceipt: {
    requested: false,
    mode: "passive",
    status: "ready",
    serverSource: "attachment",
    statePath: "/work/project/.omega/personal-process.json",
    attachedSessionId: "rt-1",
    timeoutMs: 10_000
  }
};

describe("chat health runtime", () => {
  it("builds health snapshots and compact health refs from live getters", async () => {
    let turn = 3;
    const runtime = createChatHealthRuntime({
      workspaceRoot: "/work/project",
      projectId: "project",
      sessionId: "chat-1",
      tools: [readonlyTool, mcpTool],
      mcpToolNames: new Set(["mcp.search"]),
      mcpConfigured: 1,
      mcpNotes: ["⚠ mcp degraded"],
      memoryStore: "/work/project/.omega/chat-memory.json",
      sessionStore: "/work/project/.omega/chat-sessions.json",
      setupConfigured: true,
      preactionDeny: true,
      getAgentId: () => "omega-chat",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture-provider",
      getTurn: () => turn,
      getHistory: () => [
        { role: "user", content: "hello" },
        { role: "assistant", content: "world" }
      ],
      getCost: () => ({ inputTokens: 10, outputTokens: 5, usd: 0.01, priced: true }),
      getSentinel: () => ({
        level: "ok",
        repeatStreak: 0,
        stallStreak: 0,
        totalTokens: 15,
        totalCostUsd: 0.01,
        summary: "healthy"
      }),
      getBackgroundTasks: () => [],
      getLastRunId: () => "run-1",
      getLastTraceEvents: () => 4,
      getRealtimeAttachment: () => realtimeAttachment,
      getPinnedContexts: () => [],
      getOperator: () => ({
        rawMode: false,
        verboseMode: false,
        fastMode: false,
        effort: "medium",
        personality: "default",
        goal: undefined,
        title: undefined,
        theme: "auto",
        statusline: true,
        keymap: "default",
        vimMode: false,
        activeAgent: undefined,
        sideNotes: [],
        feedbackCount: 0,
        approvedCommands: [],
        extraReadDirs: [],
        archivedAt: undefined
      })
    });

    const health = await runtime.buildHealthSnapshot(realtimeStatus);
    expect(health.healthId).toBe("chat-1:3:2:run-1");
    expect(health.status).toBe("needs-attention");
    expect(health.issues).toEqual(["1 MCP warning(s)"]);
    expect(health.tools).toMatchObject({ total: 2, readOnly: 1, mcp: 1, mcpConfigured: 1, mcpWarnings: 1 });
    expect(health.realtime).toMatchObject({
      serverSource: "attachment",
      serverUrl: "http://127.0.0.1:8787",
      attachedSessionId: "rt-1",
      notificationReceiptStatus: "ready",
      liveProbeCommand: "/realtime --live"
    });

    turn = 4;
    const nextHealth = await runtime.buildHealthSnapshot(realtimeStatus);
    expect(nextHealth.healthId).toBe("chat-1:4:2:run-1");
    expect(runtime.healthRefFromSnapshot(nextHealth)).toMatchObject({
      protocol: "omega-chat-health/v0",
      healthId: "chat-1:4:2:run-1",
      realtime: { attachedSessionId: "rt-1" },
      tools: { total: 2, mcp: 1, mcpConfigured: 1, mcpWarnings: 1 }
    });
  });

  it("builds context snapshots from current history, pins, tools, tasks, and operator state", () => {
    const runtime = createChatHealthRuntime({
      workspaceRoot: "/work/project",
      projectId: "project",
      sessionId: "chat-2",
      tools: [readonlyTool, mcpTool],
      mcpToolNames: new Set(["mcp.search"]),
      mcpConfigured: 0,
      mcpNotes: [],
      memoryStore: "injected",
      sessionStore: "injected",
      setupConfigured: false,
      preactionDeny: false,
      getAgentId: () => "omega-chat",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture-provider",
      getSystemPrompt: () => "system instructions",
      getTurn: () => 1,
      getHistory: () => [
        { role: "user", content: "inspect the repo" },
        { role: "assistant", content: "done" }
      ],
      getCost: () => ({ inputTokens: 0, outputTokens: 0, usd: 0, priced: false }),
      getSentinel: () => ({
        level: "ok",
        repeatStreak: 0,
        stallStreak: 0,
        totalTokens: 0,
        totalCostUsd: 0,
        summary: "healthy"
      }),
      getBackgroundTasks: () => [
        {
          id: "task-1",
          target: "researcher",
          task: "map commands",
          status: "running",
          startedAt: "2026-06-19T00:00:00.000Z",
          carriedTurns: 1
        }
      ],
      getLastRunId: () => undefined,
      getLastTraceEvents: () => 0,
      getRealtimeAttachment: () => undefined,
      getPinnedContexts: () => [
        { path: "README.md", mode: "read-only", addedAt: "2026-06-19T00:00:00.000Z" }
      ],
      getOperator: () => ({
        rawMode: false,
        verboseMode: true,
        fastMode: true,
        effort: "low",
        personality: "concise",
        goal: "ship chat",
        title: undefined,
        theme: "auto",
        statusline: true,
        keymap: "default",
        vimMode: false,
        activeAgent: "researcher",
        sideNotes: ["keep it chat-only"],
        feedbackCount: 1,
        approvedCommands: ["pnpm test"],
        extraReadDirs: [],
        archivedAt: undefined
      })
    });

    const snapshot = runtime.buildContextSnapshot();
    expect(snapshot.protocol).toBe("omega-chat-context/v0");
    expect(snapshot.historyMessages).toBe(2);
    expect(snapshot.userTurns).toBe(1);
    expect(snapshot.assistantTurns).toBe(1);
    expect(snapshot.pinnedContexts).toEqual([
      {
        path: "README.md",
        mode: "read-only",
        source: "/read-only",
        addedAt: "2026-06-19T00:00:00.000Z"
      }
    ]);
    expect(snapshot.tools).toEqual({ total: 2, mcp: 1, readOnly: 1 });
    expect(snapshot.budget.estimatedSystemPromptTokens).toBe(5);
    expect(snapshot.budget.estimatedToolSchemaTokens ?? 0).toBeGreaterThan(0);
    expect(snapshot.budget.toolSchemaChars ?? 0).toBeGreaterThan(snapshot.budget.systemPromptChars ?? 0);
    expect(snapshot.backgroundTasks).toHaveLength(1);
    expect(snapshot.operator.activeAgent).toBe("researcher");
    expect(snapshot.contextPack.repairLinks.map((link) => link.command)).toContain("/copy-context --json");
  });

  it("tracks dynamic getSessionId updates after /new, /fork, or /resume session switches", async () => {
    let liveId = "sess-initial";
    const rt = createChatHealthRuntime({
      workspaceRoot: "/work/project",
      projectId: "project",
      sessionId: "sess-initial",
      getSessionId: () => liveId,
      tools: [readonlyTool],
      mcpToolNames: new Set(),
      mcpConfigured: 0,
      mcpNotes: [],
      memoryStore: "/work/project/.omega/memory.json",
      sessionStore: "/work/project/.omega/chat-sessions.json",
      setupConfigured: true,
      preactionDeny: false,
      getAgentId: () => "omega-chat",
      getModel: () => "echo",
      getProviderId: () => "echo",
      getTurn: () => 0,
      getHistory: () => [],
      getCost: () => ({ inputTokens: 0, outputTokens: 0, usd: 0, priced: false }),
      getSentinel: () => ({ level: "ok", repeatStreak: 0, stallStreak: 0, totalTokens: 0, totalCostUsd: 0, summary: "ok" }),
      getBackgroundTasks: () => [],
      getLastRunId: () => undefined,
      getLastTraceEvents: () => 0,
      getRealtimeAttachment: () => undefined,
      getPinnedContexts: () => [],
      getOperator: () => ({
        rawMode: false, verboseMode: false, fastMode: false, effort: "medium", permissionMode: "default",
        personality: "default", outputStyle: "default", goal: undefined, title: undefined, theme: "auto",
        statusline: true, keymap: "default", vimMode: false, activeAgent: undefined, sideNotes: [],
        feedbackCount: 0, approvedCommands: [], extraReadDirs: [], archivedAt: undefined
      })
    });

    expect(rt.buildContextSnapshot().sessionId).toBe("sess-initial");
    liveId = "sess-forked-2";
    expect(rt.buildContextSnapshot().sessionId).toBe("sess-forked-2");
    const health = await rt.buildHealthSnapshot({ ...realtimeStatus, chatSessionId: liveId });
    expect(health.session.id).toBe("sess-forked-2");
    expect((await rt.buildPassiveRealtimeStatus()).chatSessionId).toBe("sess-forked-2");
  });
});
