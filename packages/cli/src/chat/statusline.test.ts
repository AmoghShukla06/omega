import { describe, expect, it } from "vitest";
import { renderChatStatusline } from "./statusline.js";

describe("chat statusline", () => {
  it("renders the active profile and how it was selected", () => {
    const line = renderChatStatusline({
      sessionId: "chat-123",
      projectId: "omega",
      model: "claude-sonnet-4",
      providerId: "anthropic",
      profile: { name: "work", source: "project" },
      turn: 3,
      historyMessages: 6,
      pinnedContexts: 2,
      cost: { inputTokens: 1200, outputTokens: 340, usd: 0.01234, priced: true },
      backgroundTasks: []
    });
    expect(line).toContain("profile=work/project");
  });

  it("renders a compact single-line session summary", () => {
    expect(renderChatStatusline({
      sessionId: "chat-123",
      projectId: "omega",
      model: "claude-sonnet-4",
      providerId: "anthropic",
      turn: 3,
      historyMessages: 6,
      pinnedContexts: 2,
      cost: { inputTokens: 1200, outputTokens: 340, usd: 0.01234, priced: true },
      backgroundTasks: []
    })).toBe("status: turn=3 | model=claude-sonnet-4@anthropic | session=chat-123 | project=omega | ctx=6msg/2pin | tok=1540 | cost=$0.0123 | bg=0\n");
  });

  it("renders the git branch chip between project and ctx when a branch is known", () => {
    const line = renderChatStatusline({
      sessionId: "chat-123",
      projectId: "omega",
      model: "claude-sonnet-4",
      providerId: "anthropic",
      turn: 3,
      historyMessages: 6,
      pinnedContexts: 2,
      cost: { inputTokens: 1200, outputTokens: 340, usd: 0.01234, priced: true },
      backgroundTasks: [],
      gitBranch: "feature/live-hud"
    });
    expect(line).toContain("project=omega | branch=feature/live-hud | ctx=6msg/2pin");
  });

  it("omits the branch chip entirely when no branch is known", () => {
    const line = renderChatStatusline({
      sessionId: "chat-123",
      projectId: "omega",
      model: "claude-sonnet-4",
      providerId: "anthropic",
      turn: 3,
      historyMessages: 6,
      pinnedContexts: 2,
      cost: { inputTokens: 1200, outputTokens: 340, usd: 0.01234, priced: true },
      backgroundTasks: []
    });
    expect(line).not.toContain("branch=");
  });

  it("renders optional chat-state chips when provided", () => {
    expect(renderChatStatusline({
      sessionId: "chat-123",
      projectId: "omega",
      model: "claude-sonnet-4",
      providerId: "anthropic",
      turn: 3,
      historyMessages: 6,
      pinnedContexts: 2,
      cost: { inputTokens: 1200, outputTokens: 340, usd: 0.01234, priced: true },
      backgroundTasks: [],
      mode: { effort: "high", raw: true, verbose: true, keymap: "vim" },
      agent: { id: "omega-chat", active: "researcher" },
      memory: { scope: "project", source: "injected" },
      learning: { enabled: true, readiness: "ready" },
      responseStatus: "running",
      responseDetail: "tool result",
      maxWidth: 320
    })).toBe("status: turn=3 | status=running/tool-result | mode=high/raw/verbose/vim | agent=researcher | mem=project/injected | learn=on/ready | model=claude-sonnet-4@anthropic | session=chat-123 | project=omega | ctx=6msg/2pin | tok=1540 | cost=$0.0123 | bg=0\n");
  });

  it("shows active-turn queue state while live and hides only inactive empty queues", () => {
    expect(renderChatStatusline({
      sessionId: "chat-123",
      projectId: "omega",
      model: "fixture",
      providerId: "fixture",
      turn: 2,
      historyMessages: 4,
      pinnedContexts: 1,
      cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
      backgroundTasks: [],
      queue: { queued: 0, nextTurnInputs: 0, afterTurnCommands: 0, loopCommands: 0 }
    })).not.toContain("queue=");

    expect(renderChatStatusline({
      sessionId: "chat-123",
      projectId: "omega",
      model: "fixture",
      providerId: "fixture",
      turn: 2,
      historyMessages: 4,
      pinnedContexts: 1,
      cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
      backgroundTasks: [],
      queue: { active: true, queued: 0, nextTurnInputs: 0, afterTurnCommands: 0, loopCommands: 0 },
      responseStatus: "running"
    })).toContain("status=running | queue=active:0/0next/0cmd | model=fixture");

    expect(renderChatStatusline({
      sessionId: "chat-123",
      projectId: "omega",
      model: "fixture",
      providerId: "fixture",
      turn: 2,
      historyMessages: 4,
      pinnedContexts: 1,
      cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
      backgroundTasks: [],
      queue: { active: true, queued: 3, nextTurnInputs: 2, afterTurnCommands: 1, loopCommands: 1 },
      responseStatus: "ready"
    })).toContain("status=ready | queue=active:3/2next/2cmd | model=fixture");
  });

  it("renders deterministic response status chips", () => {
    for (const responseStatus of ["queued", "running", "streaming", "retrying", "ready", "blocked", "recovery"] as const) {
      expect(renderChatStatusline({
        sessionId: "chat-123",
        projectId: "omega",
        model: "fixture",
        providerId: "fixture",
        turn: 1,
        historyMessages: 2,
        pinnedContexts: 0,
        cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
        backgroundTasks: [],
        responseStatus
      })).toContain(`status=${responseStatus}`);
    }
  });

  it("renders failed and interrupted blocked turns as recovery status chips", () => {
    expect(renderChatStatusline({
      sessionId: "chat-123",
      projectId: "omega",
      model: "fixture",
      providerId: "fixture",
      turn: 1,
      historyMessages: 2,
      pinnedContexts: 0,
      cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
      backgroundTasks: [],
      responseStatus: "blocked",
      responseDetail: "failed"
    })).toContain("status=recovery/failed");

    expect(renderChatStatusline({
      sessionId: "chat-123",
      projectId: "omega",
      model: "fixture",
      providerId: "fixture",
      turn: 1,
      historyMessages: 2,
      pinnedContexts: 0,
      cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
      backgroundTasks: [],
      responseStatus: "blocked",
      responseDetail: "interrupted"
    })).toContain("status=recovery/interrupted");
  });

  it("summarizes background task status counts", () => {
    expect(renderChatStatusline({
      sessionId: "chat-123",
      projectId: "omega",
      model: "fixture",
      providerId: "fixture",
      turn: 1,
      historyMessages: 2,
      pinnedContexts: 0,
      cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
      backgroundTasks: [
        { status: "running" },
        { status: "done" },
        { status: "done" },
        { status: "failed" },
        { status: "cancelled" }
      ]
    })).toContain("bg=running:1,done:2,failed:1,cancelled:1\n");
  });

  it("omits lower-priority fields instead of cutting model and session identifiers", () => {
    const rendered = renderChatStatusline({
      sessionId: "chat-very-long-session",
      projectId: "omega",
      model: "very-long-model-name",
      providerId: "provider",
      turn: 1,
      historyMessages: 2,
      pinnedContexts: 0,
      cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
      backgroundTasks: [],
      maxWidth: 48
    });

    expect(rendered.length).toBeLessThanOrEqual(49);
    expect(rendered).toBe("status: m=very-long-model-name@provider\n");
  });

  it("drops cost background and memory before higher-priority chips", () => {
    const rendered = renderChatStatusline({
      sessionId: "chat-123",
      projectId: "omega",
      model: "claude-sonnet-4",
      providerId: "anthropic",
      turn: 3,
      historyMessages: 6,
      pinnedContexts: 2,
      cost: { inputTokens: 1200, outputTokens: 340, usd: 0.01234, priced: true },
      backgroundTasks: [
        { status: "running" },
        { status: "failed" }
      ],
      mode: { effort: "high", raw: true, keymap: "vim" },
      agent: { id: "omega-chat", active: "researcher" },
      memory: { scope: "project", source: "injected" },
      learning: { enabled: true, readiness: "ready" },
      maxWidth: 180
    });

    expect(rendered.length).toBeLessThanOrEqual(181);
    expect(rendered).toContain("learn=on/ready");
    expect(rendered).toContain("model=claude-sonnet-4@anthropic");
    expect(rendered).toContain("session=chat-123");
    expect(rendered).toContain("ctx=6msg/2pin");
    expect(rendered).toContain("mode=high/raw/vim");
    expect(rendered).toContain("agent=researcher");
    expect(rendered).not.toContain("cost=");
    expect(rendered).not.toContain("bg=");
    expect(rendered).not.toContain("mem=");
  });

  it("retains readiness and a whole model before optional session and context fields", () => {
    const rendered = renderChatStatusline({
      sessionId: "chat-very-long-session",
      projectId: "omega",
      model: "very-long-model-name",
      providerId: "provider",
      turn: 1,
      historyMessages: 2,
      pinnedContexts: 0,
      cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
      backgroundTasks: [],
      mode: { effort: "medium", keymap: "vim" },
      agent: { id: "omega-chat", active: "coder" },
      memory: { scope: "project", source: "file" },
      learning: { enabled: false, readiness: "attention" },
      maxWidth: 72
    });

    expect(rendered.length).toBeLessThanOrEqual(73);
    expect(rendered).toContain("st=attn");
    expect(rendered).toContain("m=very-long-model-name@provider");
    expect(rendered).not.toContain("...");
    expect(rendered).not.toContain("cost=");
    expect(rendered).not.toContain("bg=");
    expect(rendered).not.toContain("mem=");
  });

  it("keeps response statuslines within terminal width", () => {
    for (const responseStatus of ["queued", "running", "streaming", "retrying", "ready", "blocked", "recovery"] as const) {
      const maxWidth = 64;
      const rendered = renderChatStatusline({
        sessionId: "chat-very-long-session-id-for-live-response",
        projectId: "omega",
        model: "very-long-model-name-for-terminal-width",
        providerId: "provider",
        turn: 99,
        historyMessages: 120,
        pinnedContexts: 8,
        cost: { inputTokens: 999_999, outputTokens: 888_888, usd: 123.456, priced: true },
        backgroundTasks: [{ status: "running" }, { status: "failed" }],
        responseStatus,
        responseDetail: "long detail label that should be compacted",
        learning: { enabled: true, readiness: "ready" },
        queue: { queued: 2, nextTurnInputs: 1, afterTurnCommands: 1 },
        maxWidth
      });

      expect(rendered.length).toBeLessThanOrEqual(maxWidth + 1);
      expect(rendered).toContain(`status=${responseStatus}`);
      expect(rendered).not.toMatch(/(?:model|session|m|s)=(?:\s|$)/);
      for (const part of rendered.trimEnd().slice("status: ".length).split(" | ")) {
        if (/^(model|m)=/.test(part)) expect(part.split("=")[1]).toBe("very-long-model-name-for-terminal-width@provider");
        if (/^(session|s)=/.test(part)) expect(part.split("=")[1]).toBe("chat-very-long-session-id-for-live-response");
      }
      expect(rendered.endsWith("\n")).toBe(true);
    }
  });

  it("shows cache reads, writes and hit rate when cache usage is known", () => {
    const rendered = renderChatStatusline({
      sessionId: "chat-123",
      projectId: "omega",
      model: "fixture",
      providerId: "fixture",
      turn: 2,
      historyMessages: 4,
      pinnedContexts: 1,
      cost: {
        inputTokens: 2_000,
        outputTokens: 100,
        usd: 0.02,
        priced: true,
        cacheReadInputTokens: 1_500,
        cacheWriteInputTokens: 500,
        cacheHitRate: 0.75
      },
      backgroundTasks: []
    });
    expect(rendered).toContain("cache=1500r/500w/75%");
  });
});
