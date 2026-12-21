import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import type { ChatPinnedContext } from "./context-files.js";
import { createCompactSlashCommand, type ChatCompactArgs, type ChatCompactReceipt } from "./compact-surface.js";
import { createContextSlashCommands } from "./context-surface.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import type { ChatContextSnapshot } from "./status-formatters.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

// item 3: the human (non --json) output of /compact, /compact --dry-run and /context speaks in
// user terms. Internal runtime words stay inside the --json receipts only.
const INTERNAL_WORDS = /\b(organism|organisms|society|societies|workflow|workflows)\b/i;

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function preflightBlockedReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "synthetic integration work",
      signalCount: 2,
      signals: ["compact", "context"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-synthetic",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect the synthetic organism status before the next turn."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked"
      }
    }
  };
}

function societyRouteReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "society",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "synthetic society workflow request",
      signalCount: 1,
      signals: ["parallel"]
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      taskTree: {
        expected: true,
        toolCalled: true,
        parallelTeamRoutes: [{ nodeId: "node-synthetic", title: "synthetic review", parallelTeams: ["team-a", "team-b"] }]
      }
    }
  };
}

const RECEIPTS: ReadonlyArray<readonly [string, () => ChatWorkflowTurnReceipt]> = [
  ["preflight-blocked multi-agent turn", preflightBlockedReceipt],
  ["agent-team turn", societyRouteReceipt]
];

function compactReceipt(args: ChatCompactArgs, status: ChatCompactReceipt["status"]): ChatCompactReceipt {
  return {
    protocol: "omega-chat-compact/v0",
    generatedAt: "2026-06-19T00:00:00.000Z",
    status,
    request: {
      dryRun: args.dryRun,
      keepRecent: args.keepRecent,
      ...(args.instructions.length > 0 ? { instructions: args.instructions } : {})
    },
    session: { id: "session-synthetic", project: "project-synthetic", workspace: "/tmp/omega-synthetic" },
    runtime: { model: "model-synthetic", provider: "provider-synthetic" },
    plan: { totalMessages: 8, estimatedTokens: 1200, summarizeMessages: 4, keepMessages: args.keepRecent, overBudget: false },
    safety: { runsShell: false, readsSecrets: false, modelSummaryCall: status === "compacted", normalTurn: false, writesTranscript: status === "compacted" },
    next: ["/context", "/status"]
  } as ChatCompactReceipt;
}

function compactSurface(receipt: ChatWorkflowTurnReceipt, json = false) {
  const out = capture();
  const command = createCompactSlashCommand<undefined>({
    io: { stdout: out.stdout },
    json,
    getLastWorkflowReceipt: () => receipt,
    compact: async (args) => compactReceipt(args, args.dryRun ? "planned" : "compacted")
  });
  return { command, out };
}

function contextSnapshot(root: string): ChatContextSnapshot {
  return {
    protocol: "omega-chat-context/v0",
    sessionId: "session-synthetic",
    projectId: "project-synthetic",
    workspace: root,
    model: "model-synthetic",
    provider: "provider-synthetic",
    historyMessages: 0,
    userTurns: 0,
    assistantTurns: 0,
    pinnedContexts: [],
    sourceRefs: [],
    budget: {
      historyMessages: 0,
      historyChars: 0,
      estimatedHistoryTokens: 0,
      pinnedContexts: 0,
      sourceRefs: 0,
      toolDefinitions: 0,
      backgroundTasks: 0,
      omittedItems: 0,
      snapshotPreviewChars: 0,
      hardLimits: { pinnedFileMaxLines: 400, pinnedDirectoryMaxEntries: 60 }
    },
    omitted: [],
    contextPack: {
      protocol: "omega-chat-context-pack/v0",
      status: "needs-context",
      repairLinks: [{ id: "context:pin-editable", effect: "pin", command: "/add <path>", reason: "pin a file the next turn should edit" }],
      next: "/add <path>"
    },
    tools: { total: 0, mcp: 0, readOnly: 0 },
    backgroundTasks: [],
    operator: {
      rawMode: false,
      verboseMode: false,
      fastMode: false,
      effort: "medium",
      personality: "default",
      theme: "auto",
      statusline: true,
      keymap: "default",
      vimMode: false,
      sideNotes: [],
      feedbackCount: 0,
      approvedCommands: [],
      extraReadDirs: []
    }
  } as unknown as ChatContextSnapshot;
}

function contextSurface(root: string, receipt: ChatWorkflowTurnReceipt, json = false) {
  const out = capture();
  const pinnedContexts: ChatPinnedContext[] = [];
  const commands = createContextSlashCommands<{ pendingTurnInput: string | undefined }>({
    io: { stdout: out.stdout },
    json,
    sandbox: new LocalSandbox(chatSandboxPolicy(root)),
    pinnedContexts,
    getSnapshot: () => contextSnapshot(root),
    getLatestAssistantMessage: () => "assistant reply",
    getLastWorkflowReceipt: () => receipt
  });
  const registry = new ChatSlashRegistry<{ pendingTurnInput: string | undefined }>().registerAll(commands);
  return { out, registry, ctx: { pendingTurnInput: undefined } };
}

describe("compact and context human output uses user terms", () => {
  for (const [label, receipt] of RECEIPTS) {
    for (const line of ["/compact --dry-run", "/compact keep the synthetic plan"]) {
      it(`${line} after a ${label} shows the last-turn line without internal words`, async () => {
        const surface = compactSurface(receipt());
        await surface.command.run(line, undefined);
        const text = surface.out.text();
        expect(text).toMatch(/last turn\s*:/);
        expect(text).toContain("/route last --json");
        expect(text).not.toMatch(INTERNAL_WORDS);
      });
    }

    it(`/compact with invalid arguments after a ${label} keeps internal words out of the error`, async () => {
      const surface = compactSurface(receipt());
      await surface.command.run("/compact --keep nope", undefined);
      const text = surface.out.text();
      expect(text).toContain("Command not run");
      expect(text).not.toMatch(INTERNAL_WORDS);
    });

    for (const line of ["/context", "/context next", "/context release"]) {
      it(`${line} after a ${label} shows the last-turn line without internal words`, async () => {
        const root = mkdtempSync(path.join(tmpdir(), "omega-context-user-terms-"));
        try {
          const surface = contextSurface(root, receipt());
          await expect(surface.registry.dispatch(line, surface.ctx)).resolves.toBe(true);
          const text = surface.out.text();
          expect(text).toMatch(/last turn\s*:?\s/);
          // `/workflow` is the name of a chat command; a mention of that command is a user term.
          expect(text.replace(/\/workflow\b/g, "/<command>")).not.toMatch(INTERNAL_WORDS);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });
    }
  }

  it("/compact --dry-run renders the parallel agent-team route in user terms", async () => {
    const surface = compactSurface(societyRouteReceipt());
    await surface.command.run("/compact --dry-run", undefined);
    expect(surface.out.text()).toMatch(/last turn\s*: parallel agents: node-synthetic 2 teams \| details=\/route last --json \| change=\/route\n/);
  });

  it("--json receipts keep the workflow field and its route-control value", async () => {
    const surface = compactSurface(preflightBlockedReceipt(), true);
    await surface.command.run("/compact --dry-run", undefined);
    const parsed = JSON.parse(surface.out.text().trim()) as { compact: { workflow?: { control: string; summary: string } } };
    expect(parsed.compact.workflow?.control).toBe("/route elastic|auto|direct|organism|society");
    expect(parsed.compact.workflow?.summary).toMatch(/^needs setup: /);

    const root = mkdtempSync(path.join(tmpdir(), "omega-context-user-terms-json-"));
    try {
      const context = contextSurface(root, societyRouteReceipt(), true);
      await context.registry.dispatch("/context", context.ctx);
      const snapshot = JSON.parse(context.out.text().trim()) as { context: { workflow?: { summary: string; control: string } } };
      expect(snapshot.context.workflow?.summary).toBe("parallel society: node-synthetic 2 teams");
      expect(snapshot.context.workflow?.control).toBe("/route elastic|auto|direct|organism|society");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("user-term rewrites leave ids and commands alone (review)", () => {
  it("rewrites label words but not hyphenated ids or slash commands", async () => {
    const { formatWorkflowCockpitSummaryForUser } = await import("./workflow-cockpit-summary.js");
    const line = formatWorkflowCockpitSummaryForUser({
      summary: "parallel society: workflow-docs 2 teams; merge review id society-research; run /society --json; organism ready",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society"
    } as Parameters<typeof formatWorkflowCockpitSummaryForUser>[0]);
    expect(line).toContain("parallel agents:");
    expect(line).toContain("workflow-docs");
    expect(line).toContain("society-research");
    expect(line).toContain("/society --json");
    expect(line).toContain("multi-agent ready");
  });
});
