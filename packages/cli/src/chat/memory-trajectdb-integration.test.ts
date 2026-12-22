import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  distillProceduralPlaybook,
  extractUtilityMetrics,
  InMemoryMemoryStore,
  recordActionEpisode,
  saveProceduralPlaybook
} from "@omega/core";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createDreamSlashCommand } from "./dream-slash-command.js";
import {
  createLivingMemoryCoordinator,
  DEFAULT_DREAM_READY_THRESHOLD,
  formatLivingMemoryStatusLine,
  selectRecalledPlaybooks
} from "./living-memory-bridge.js";
import { formatTuiMemoryBoard } from "./memory-operator.js";
import { createMemoryTransparencySlashCommand } from "./memory-transparency-surface.js";
import { statusToolCardDetail } from "./status-tool-card-summary.js";
import { createTrajectDbBridge } from "./trajectdb-bridge.js";
import {
  renderOmegaTuiSelfAwareness,
  type OmegaTuiSelfAwarenessInput
} from "./tui-self-awareness.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function captureIo() {
  const chunks: string[] = [];
  return {
    stdout: {
      write(text: string): boolean {
        chunks.push(text);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

describe("Living Memory + Dreaming + TrajectDB end-to-end synergy", () => {
  it("auto-captures redacted task episodes, respects userId tenancy, notifies when ready for /dream, and resets cleanly after /dream", async () => {
    const ws = makeTempDir("omega-lm-ws-");
    const storeFile = path.join(ws, "trajectories.jsonl");
    const memory = new InMemoryMemoryStore();
    const trajectDb = createTrajectDbBridge({
      workspaceRoot: ws,
      storePath: storeFile,
      autoDetect: false
    });
    const coordinator = createLivingMemoryCoordinator({
      memory,
      projectId: "proj-alpha",
      agentId: "omega-chat",
      dreamThreshold: 3,
      dreamStateDir: path.join(ws, ".omega"),
      trajectDb
    });

    expect(DEFAULT_DREAM_READY_THRESHOLD).toBe(5);
    expect(coordinator.isEnabled()).toBe(true);

    // Redaction check: secret tokens never reach stored episode content
    const fakeSecret = "sk-ant-api03-99999999999999999999999999";
    const ep1 = await coordinator.captureTaskEpisode({
      goal: `Fix OAuth refresh with key ${fakeSecret}`,
      status: "completed",
      verifyVerdict: "pass",
      toolsUsed: ["edit_file", "shell"],
      filesChanged: ["src/oauth.ts"],
      lessons: [`Avoid printing ${fakeSecret}`],
      sessionId: "s-1"
    });
    expect(ep1.captured).toBe(true);
    expect(ep1.dreamNotice).toBeUndefined();

    const storedAll = await memory.list();
    expect(storedAll).toHaveLength(1);
    expect(storedAll[0]!.content).not.toContain(fakeSecret);
    expect(storedAll[0]!.tags).not.toContain("user-fact"); // never pollutes user-fact tags!
    expect(storedAll[0]!.tags).toContain("episode");

    // Capture 2nd & 3rd episodes -> crosses threshold=3 and emits clean /dream readiness notice once
    const ep2 = await coordinator.captureTaskEpisode({
      goal: "Add BM25 trajectory ranking",
      status: "completed",
      verifyVerdict: "pass",
      toolsUsed: ["file_write", "shell"],
      filesChanged: ["src/trajectdb.ts"],
      sessionId: "s-1"
    });
    expect(ep2.dreamNotice).toBeUndefined();

    const ep3 = await coordinator.captureTaskEpisode({
      goal: "Add verify-tree monotone rollback",
      status: "completed",
      verifyVerdict: "pass",
      toolsUsed: ["edit_file", "shell"],
      filesChanged: ["src/verify-tree.ts"],
      sessionId: "s-1"
    });
    expect(ep3.captured).toBe(true);
    expect(ep3.dreamNotice).toContain("/dream");
    expect(coordinator.telemetry().dreamReady).toBe(true);
    expect(coordinator.telemetry().episodesSinceLastDream).toBe(3);

    // 4th episode does not spam duplicate dream notice before consolidation
    const ep4 = await coordinator.captureTaskEpisode({
      goal: "Add MCP smart routing",
      status: "completed",
      verifyVerdict: "pass",
      toolsUsed: ["edit_file"],
      filesChanged: ["src/mcp-bridge.ts"],
      sessionId: "s-1"
    });
    expect(ep4.dreamNotice).toBeUndefined();

    // Recall counts update and surface cleanly in /memory board and transparency command
    coordinator.recordRecall(2);
    const board = formatTuiMemoryBoard(storedAll, { livingMemory: coordinator.telemetry() });
    expect(board).toContain("living memory: 2 recalled · 4 new episodes · 0 dreams · ready for /dream");

    const memOut = captureIo();
    const memRegistry = new ChatSlashRegistry<undefined>();
    memRegistry.register(createMemoryTransparencySlashCommand({
      memory,
      projectId: "proj-alpha",
      sessionId: "s-1",
      agentId: "omega-chat",
      json: false,
      io: { stdout: memOut.stdout },
      getLivingMemoryTelemetry: () => coordinator.telemetry()
    }));
    await memRegistry.dispatch("/memory --json", undefined);
    const memJson = JSON.parse(memOut.text().trim()) as { livingMemory?: { recallCount: number; dreamReady: boolean } };
    expect(memJson.livingMemory).toMatchObject({ recallCount: 2, dreamReady: true });

    // Run real /dream cycle -> resets episodesSinceLastDream, increments dreamCount, and logs consolidation trace to TrajectDB!
    const dreamOut = captureIo();
    const dreamRegistry = new ChatSlashRegistry<undefined>();
    dreamRegistry.register(createDreamSlashCommand({
      memory,
      json: false,
      io: { stdout: dreamOut.stdout },
      stateDir: path.join(ws, ".omega"),
      onDreamComplete: (receipt) => coordinator.observeDreamCycle(receipt)
    }));
    await dreamRegistry.dispatch("/dream", undefined);

    expect(coordinator.telemetry().dreamCount).toBe(1);
    expect(coordinator.telemetry().episodesSinceLastDream).toBe(0);
    expect(coordinator.telemetry().dreamReady).toBe(false);
    expect(trajectDb.getStatus().totalTrajectories).toBe(1);
    expect(trajectDb.listRecent(1)[0]!.goal).toContain("Living Memory dream consolidation");
  });

  it("records recalled playbook outcomes and keeps lifecycle state through /dream", async () => {
    const memory = new InMemoryMemoryStore();
    const tenant = { scope: "workspace" as const, workspaceId: "proj-playbooks", agentId: "omega-chat" };
    const episode = await recordActionEpisode(memory, tenant, {
      episodeId: "episode-playbook",
      goal: "Deploy the worker safely",
      actions: [{ tool: "shell", argsSummary: "deploy-worker", status: "ok" }],
      resolution: "Deploy the worker and check its health.",
      outcome: "success"
    });
    const playbook = distillProceduralPlaybook([episode.episode], { slug: "deploy-worker" });
    expect(playbook).toBeDefined();
    const saved = await saveProceduralPlaybook(memory, tenant, playbook!);
    const coordinator = createLivingMemoryCoordinator({
      memory,
      projectId: tenant.workspaceId,
      agentId: tenant.agentId,
      dreamStateDir: makeTempDir("omega-playbook-dream-")
    });

    coordinator.recordRecall(1, [saved.record.id]);
    const captured = await coordinator.captureTaskEpisode({
      goal: "Deploy the worker safely",
      status: "completed",
      verifyVerdict: "pass",
      toolsUsed: ["shell"],
      filesChanged: ["deploy-worker.sh"],
      recalledPlaybookIds: [saved.record.id],
      sessionId: "session-playbook"
    });
    expect(captured.captured).toBe(true);

    const afterPass = (await memory.list()).find((record) => record.id === saved.record.id);
    expect(afterPass).toBeDefined();
    expect(extractUtilityMetrics(afterPass!).recalledCount).toBe(1);
    expect(extractUtilityMetrics(afterPass!).helpedCount).toBe(1);
    expect(extractUtilityMetrics(afterPass!).status).toBe("verified");

    coordinator.recordRecall(1, [saved.record.id]);
    const failed = await coordinator.captureTaskEpisode({
      goal: "Deploy the worker safely",
      status: "completed",
      verifyVerdict: "fail",
      toolsUsed: ["shell"],
      filesChanged: ["deploy-worker.sh"],
      recalledPlaybookIds: [saved.record.id],
      sessionId: "session-playbook-2"
    });
    expect(failed.captured).toBe(true);
    const afterFail = (await memory.list()).find((record) => record.id === saved.record.id);
    expect(extractUtilityMetrics(afterFail!).failedAfterRecallCount).toBe(1);

    const dreamOut = captureIo();
    const dreamRegistry = new ChatSlashRegistry<undefined>();
    dreamRegistry.register(createDreamSlashCommand({
      memory,
      json: false,
      io: { stdout: dreamOut.stdout },
      stateDir: makeTempDir("omega-playbook-dream-state-"),
      onDreamComplete: (receipt) => coordinator.observeDreamCycle(receipt)
    }));
    await dreamRegistry.dispatch("/dream", undefined);

    const afterDream = (await memory.list()).find((record) => record.id === saved.record.id);
    expect(extractUtilityMetrics(afterDream!).status).toBe("candidate");
  });

  it("stops offering a playbook the feedback loop demoted after recorded failures", async () => {
    const memory = new InMemoryMemoryStore();
    const tenant = { scope: "workspace" as const, workspaceId: "proj-demoted", agentId: "omega-chat" };
    const save = async (slug: string) => {
      const episode = await recordActionEpisode(memory, tenant, {
        episodeId: `episode-${slug}`,
        goal: `Run ${slug}`,
        actions: [{ tool: "shell", argsSummary: slug, status: "ok" }],
        resolution: `Run ${slug} and check its health.`,
        outcome: "success"
      });
      return (await saveProceduralPlaybook(memory, tenant, distillProceduralPlaybook([episode.episode], { slug })!)).record.id;
    };
    const failing = await save("restart-worker");
    const healthy = await save("drain-queue");
    const coordinator = createLivingMemoryCoordinator({
      memory,
      projectId: tenant.workspaceId,
      agentId: tenant.agentId,
      dreamStateDir: makeTempDir("omega-demoted-dream-")
    });
    const offered = async () => selectRecalledPlaybooks((await memory.list()).map((record) => ({ record, score: 1 })))
      .map(({ recordId }) => recordId);
    expect(await offered()).toEqual(expect.arrayContaining([failing, healthy]));

    for (const sessionId of ["session-fail-1", "session-fail-2"]) {
      coordinator.recordRecall(1, [failing]);
      const captured = await coordinator.captureTaskEpisode({
        goal: "Restart the worker",
        status: "completed",
        verifyVerdict: "fail",
        toolsUsed: ["shell"],
        filesChanged: ["restart-worker.sh"],
        recalledPlaybookIds: [failing],
        sessionId
      });
      expect(captured.captured).toBe(true);
    }
    const demoted = (await memory.list()).find((record) => record.id === failing);
    expect(extractUtilityMetrics(demoted!).status).toBe("demoted");
    expect(await offered()).toEqual([healthy]);
  });

  it("renders Living Memory & MCP Smart Routing readouts cleanly in TUI status tool cards", () => {
    const memCard = statusToolCardDetail("memory_status", {
      memory: { recordCount: 12, learnedCount: 3, scopes: { counts: { workspace: 10, session: 2 } } },
      sharedBrain: { attached: true, shared: true },
      livingMemory: { recallCount: 4, episodesSinceLastDream: 5, dreamCount: 2, dreamReady: true },
      latestWorkflow: { present: false }
    });
    expect(memCard).toContain("living recall 4 · episodes 5 · dreams 2 · /dream ready");

    const toolCard = statusToolCardDetail("tooling_status", {
      tools: { total: 35, mcp: 18, writesOrActs: 6, toolSearchEnabled: true },
      mcp: {
        servers: { total: 2 },
        bridgedTools: { total: 18 },
        smartRouting: { active: true, deferredCount: 18, savedTokens: 2400, savingsPct: 64 }
      },
      connectors: { configured: 2 },
      drivers: { browser: { available: true } },
      latestWorkflow: { present: false }
    });
    expect(toolCard).toContain("mcp smart routing on · deferred 18 · saved ~2400 tok (-64%)");
    expect(formatLivingMemoryStatusLine({
      enabled: true,
      recallCount: 3,
      episodesCaptured: 5,
      episodesSinceLastDream: 5,
      dreamCount: 1,
      dreamReadyThreshold: 5,
      dreamReady: true,
      trajectDbCount: 9
    })).toBe("living memory: 3 recalled · 5 new episodes · 1 dream · ready for /dream · 9 traces");
  });
});

describe("Founder Mandate — Full Dynamic Self-Awareness (enabled AND disabled states across all 5 capability pillars)", () => {
  const ALL_SLASH_COMMANDS = [
    "/help", "/model", "/status", "/why", "/verify", "/rewind",
    "/memory", "/dream", "/evolve", "/trajectdb", "/traces",
    "/mcp", "/skills", "/hooks", "/plan", "/compact",
    "/agents", "/society", "/tasks", "/sandbox", "/permissions", "/exit"
  ] as const;

  it("truthfully advertises EVERY enabled superpower in detailed & compact self-awareness prompts", () => {
    const enabledInput: OmegaTuiSelfAwarenessInput = {
      surface: "tui",
      registeredSlashCommands: ALL_SLASH_COMMANDS,
      activeTools: ["file_read", "edit_file", "shell", "web_search", "tool_search"],
      deferredTools: ["delegate_to_society", "jira_search_issues"],
      model: "claude-opus-5-5",
      workspacePath: "/work/omega",
      permissionMode: "auto-edit",
      verifyTree: { mode: "deep", lastVerdict: "pass", totalRuns: 4, totalRollbacks: 1 },
      memory: { enabled: true, learningEnabled: true, scopes: ["session", "workspace"] },
      livingMemory: {
        enabled: true,
        autoRecall: true,
        autoCapture: true,
        recallCount: 7,
        episodesCaptured: 6,
        episodesSinceLastDream: 6,
        dreamCount: 2,
        dreamReady: true
      },
      trajectDb: {
        connected: true,
        url: "http://127.0.0.1:8090",
        storePath: "/home/dev/.omega/trajectories/trajectories.jsonl",
        totalTrajectories: 42,
        recallEnabled: true
      },
      mcpServers: [{ name: "jira", status: "connected", toolCount: 18 }],
      mcpToolCount: 18,
      mcpSmartRouting: {
        active: true,
        deferredCount: 18,
        totalMcpTools: 18,
        savedTokens: 2800,
        savingsPct: 68
      },
      loadedSkills: ["deploy-check", "pr-review"],
      hooks: { status: "active", totalHooks: 1, events: ["PostToolUse"] },
      sandbox: { mode: "local workspace", isolated: false },
      browser: { available: true, autonomy: "auto" }
    };

    const detailed = renderOmegaTuiSelfAwareness(enabledInput, { detail: "detailed" });
    // 1. Verification & Rollback
    expect(detailed).toContain("Verify-Tree=deep");
    expect(detailed).toContain("Monotone Checkpoint Ascent");
    expect(detailed).toContain("1 regression rollback(s)");
    expect(detailed).toContain("/verify");
    expect(detailed).toContain("/rewind");
    // 2. Living Memory & Dreaming
    expect(detailed).toContain("Living Memory (@omega/memory): auto-recall=on, auto-capture=on");
    expect(detailed).toContain("6 episode(s), 2 dream cycle(s) (ready for /dream)");
    expect(detailed).toContain("/memory, /dream, /evolve");
    // 3. TrajectDB & Closed-Loop Trajectory Learning
    expect(detailed).toContain("connected to Rust TrajectDB at `http://127.0.0.1:8090`");
    expect(detailed).toContain("42 stored trajectories");
    expect(detailed).toContain("pre-turn trajectory recall=on");
    expect(detailed).toContain("/trajectdb, /traces");
    // 4. MCP & Smart Tool Routing
    expect(detailed).toContain("connected: jira (18 tools)");
    expect(detailed).toContain("smart progressive routing (deferLoading via `tool_search`): active (18/18 deferred, ~2800 tokens saved, -68%)");
    // 5. Skills, Subagents/Teams, Approval Posture, Model, Workspace Tools & Slash Commands
    expect(detailed).toContain(".agents/skills");
    expect(detailed).toContain(".omega/skills");
    expect(detailed).toContain("~/.omega/skills");
    expect(detailed).toContain("2 loaded (deploy-check, pr-review)");
    expect(detailed).toContain("approval=auto-edit");
    expect(detailed).toContain("model=claude-opus-5-5");
    expect(detailed).toContain("/status");
    expect(detailed).toContain("/why");
    expect(detailed).toContain("/skills");
    expect(detailed).toContain("/help");

    // Compact prompt also stays tight while carrying live state
    const compact = renderOmegaTuiSelfAwareness(enabledInput, { detail: "compact" });
    expect(compact).toContain("verify=deep(pass)");
    expect(compact).toContain("ep=6/dr=2(/dream)");
    expect(compact).toContain("trajectdb=http://127.0.0.1:8090[42;recall=on](/trajectdb)");
    expect(compact).toContain("smart-routing:18/18,-68%");
    expect(compact.length).toBeLessThan(900);
  });

  it("truthfully reports DISABLED / local-fallback / unconfigured states and NEVER hallucinates unregistered commands", () => {
    const disabledInput: OmegaTuiSelfAwarenessInput = {
      surface: "cli",
      registeredSlashCommands: ["/help", "/status", "/verify", "/trajectdb"],
      activeTools: ["file_read", "shell"],
      deferredTools: [],
      model: "echo",
      workspacePath: "/work/min",
      permissionMode: "plan",
      verifyTree: { mode: "off" },
      memory: { enabled: false, learningEnabled: false },
      livingMemory: {
        enabled: false,
        autoRecall: false,
        autoCapture: false,
        recallCount: 0,
        episodesCaptured: 0,
        dreamCount: 0,
        dreamReady: false
      },
      trajectDb: {
        connected: false,
        storePath: "~/.omega/trajectories/trajectories.jsonl",
        totalTrajectories: 0,
        recallEnabled: false
      },
      mcpServers: [],
      mcpToolCount: 0,
      mcpSmartRouting: {
        active: false,
        deferredCount: 0,
        totalMcpTools: 0,
        savedTokens: 0,
        savingsPct: 0
      },
      loadedSkills: [],
      hooks: { status: "none", totalHooks: 0, events: [] },
      sandbox: { mode: "local workspace", isolated: false },
      browser: { available: false }
    };

    const detailed = renderOmegaTuiSelfAwareness(disabledInput, { detail: "detailed" });
    expect(detailed).toContain("Verify-Tree=off");
    expect(detailed).not.toContain("Monotone Checkpoint Ascent");
    expect(detailed).toContain("memory=off");
    expect(detailed).not.toContain("auto-recall=on");
    expect(detailed).toContain("local JSONL fallback (`~/.omega/trajectories/trajectories.jsonl`)");
    expect(detailed).toContain("0 stored trajectories");
    expect(detailed).toContain("pre-turn trajectory recall=off");
    expect(detailed).not.toContain("connected to Rust TrajectDB");
    expect(detailed).toContain("MCP: none connected; smart progressive routing (deferLoading via `tool_search`): inactive");
    expect(detailed).toContain("skills: 0 loaded");
    expect(detailed).toContain("approval=plan");
    // Must NEVER hallucinate unregistered slash commands!
    expect(detailed).not.toContain("/dream");
    expect(detailed).not.toContain("/evolve");
    expect(detailed).not.toContain("/rewind");
    expect(detailed).not.toContain("/traces");
    expect(detailed).not.toContain("/mcp");

    const compact = renderOmegaTuiSelfAwareness(disabledInput, { detail: "compact" });
    expect(compact).toContain("verify=off");
    expect(compact).toContain("living=off");
    expect(compact).toContain("trajectdb=local[0;recall=off](/trajectdb)");
    expect(compact).not.toContain("smart-routing:");
    expect(compact).not.toContain("/dream");
  });
});
