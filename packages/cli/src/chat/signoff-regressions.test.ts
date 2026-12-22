import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { forgetUserFactsReport, rememberVerifiedUserFact } from "./memory-operator.js";
import { createTrajectDbBridge, defaultTrajectDbStorePath } from "./trajectdb-bridge.js";
import { resolveConnectBackend } from "../connect/backend.js";
import { OmegaConnectStore } from "../connect/store.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";

const temps: string[] = [];
function scratch(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("/forget derived-record scoping", () => {
  it("preserves unrelated learned lessons when /forget matches no user fact or shares a keyword with an erased fact", async () => {
    const store = new InMemoryMemoryStore();
    const ctx = { projectId: "proj-forget-scope", agentId: "agent-1", sessionId: "sess-1" };

    // Seed an unrelated learned procedural lesson mentioning postgres
    const unrelatedLesson = await store.put({
      content: "Always create a covering index on postgres foreign keys before running migrations.",
      scope: "workspace",
      agentId: ctx.agentId,
      importance: 0.9,
      workspaceId: ctx.projectId,
      tags: ["lesson", "postgres"],
      metadata: { source: "dream", sessionId: ctx.sessionId }
    });

    // 1. When no user-fact matches `/forget postgres`, ZERO records (and ZERO learned lessons) are deleted.
    const emptyReport = await forgetUserFactsReport(store, "postgres", ctx);
    expect(emptyReport.erased).toEqual([]);
    expect(await store.get(unrelatedLesson.id)).toBeDefined();

    // 2. Seed a user-fact and a derived record explicitly referencing that user-fact's id.
    const remembered = await rememberVerifiedUserFact(store, "I use postgres on port 5439 locally", ctx, "command");
    expect(remembered.ok).toBe(true);
    if (!remembered.ok || remembered.id === undefined) return;
    const rememberedId = remembered.id;

    const derivedFromFact = await store.put({
      content: "Consolidated preference: local database uses port 5439.",
      scope: "workspace",
      agentId: ctx.agentId,
      importance: 0.7,
      workspaceId: ctx.projectId,
      tags: ["consolidated"],
      metadata: { sourceFactIds: [rememberedId], sessionId: ctx.sessionId }
    });

    const report = await forgetUserFactsReport(store, "postgres", ctx);
    expect(report.erased.map((e) => e.content)).toContain("I use postgres on port 5439 locally");
    expect(report.erased.map((e) => e.content)).toContain("Consolidated preference: local database uses port 5439.");
    expect(await store.get(rememberedId)).toBeUndefined();
    expect(await store.get(derivedFromFact.id)).toBeUndefined();
    // Unrelated lesson sharing the word "postgres" MUST survive!
    expect(await store.get(unrelatedLesson.id)).toBeDefined();
  });
});

describe("TrajectDB bridge full-history inspect & legacy upgrade migration", () => {
  it("inspect finds trajectories older than the 200-row in-memory cache", async () => {
    const dir = scratch("omega-tdb-200-");
    const storePath = path.join(dir, "trajectories.jsonl");
    const rows = Array.from({ length: 225 }, (_, i) => ({
      id: `traj-old-${String(i).padStart(4, "0")}`,
      workspace: dir,
      goal: `Task number ${i}`,
      model: "gpt-4o-mini",
      toolsUsed: [],
      filesChanged: [],
      verifyVerdict: "pass",
      status: "completed",
      lessons: [],
      tokens: { input: 10, output: 5 },
      costUsd: 0.001,
      durationMs: 50,
      timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString()
    }));
    writeFileSync(storePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const bridge = createTrajectDbBridge({ workspaceRoot: dir, storePath, autoDetect: false });
    expect(bridge.getStatus().totalTrajectories).toBe(225);
    const oldest = bridge.inspect("traj-old-0000");
    expect(oldest?.id).toBe("traj-old-0000");
    expect(oldest?.goal).toBe("Task number 0");
    const newest = bridge.inspect("traj-old-0224");
    expect(newest?.id).toBe("traj-old-0224");
  });

  it("migrates legacy v1.0.1 trajectories non-destructively into --memory-store and --user scoped stores without cross-user leakage", () => {
    const home = scratch("omega-tdb-mig-home-");
    const wsA = scratch("omega-tdb-mig-wsa-");
    const wsB = scratch("omega-tdb-mig-wsb-");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: home };
    const legacyPath = defaultTrajectDbStorePath(env);
    mkdirSync(path.dirname(legacyPath), { recursive: true });
    writeFileSync(
      legacyPath,
      [
        JSON.stringify({
          id: "legacy-wsa-01",
          workspace: wsA,
          goal: "Fix auth route in workspace A",
          model: "gpt-4o",
          toolsUsed: [],
          filesChanged: [],
          verifyVerdict: "pass",
          status: "completed",
          lessons: [],
          tokens: { input: 10, output: 10 },
          costUsd: 0.01,
          durationMs: 100,
          timestamp: "2026-12-10T00:00:00.000Z"
        }),
        JSON.stringify({
          id: "legacy-wsb-02",
          workspace: wsB,
          goal: "Unrelated workspace B trace",
          model: "gpt-4o",
          toolsUsed: [],
          filesChanged: [],
          verifyVerdict: "pass",
          status: "completed",
          lessons: [],
          tokens: { input: 10, output: 10 },
          costUsd: 0.01,
          durationMs: 100,
          timestamp: "2026-12-10T00:01:00.000Z"
        }),
        JSON.stringify({
          id: "legacy-user-alice-03",
          workspace: wsA,
          userId: "alice",
          goal: "Alice private task",
          model: "gpt-4o",
          toolsUsed: [],
          filesChanged: [],
          verifyVerdict: "pass",
          status: "completed",
          lessons: [],
          tokens: { input: 10, output: 10 },
          costUsd: 0.01,
          durationMs: 100,
          timestamp: "2026-12-10T00:02:00.000Z"
        })
      ].join("\n") + "\n",
      "utf8"
    );

    // 1. Custom --memory-store scoped path picks up workspace A's unscoped legacy trace only.
    const scopedPath = path.join(wsA, "custom-mem", "trajectories.jsonl");
    const wsABridge = createTrajectDbBridge({ workspaceRoot: wsA, env, storePath: scopedPath, autoDetect: false });
    expect(wsABridge.inspect("legacy-wsa-01")?.goal).toBe("Fix auth route in workspace A");
    expect(wsABridge.inspect("legacy-wsb-02")).toBeUndefined();
    expect(wsABridge.inspect("legacy-user-alice-03")).toBeUndefined();

    // 2. Per-user bridge for alice picks up alice's legacy trace; bob sees nothing.
    const aliceBridge = createTrajectDbBridge({ workspaceRoot: wsA, env, userId: "alice", autoDetect: false });
    expect(aliceBridge.inspect("legacy-user-alice-03")?.goal).toBe("Alice private task");
    expect(aliceBridge.inspect("legacy-wsa-01")).toBeUndefined();

    const bobBridge = createTrajectDbBridge({ workspaceRoot: wsA, env, userId: "bob", autoDetect: false });
    expect(bobBridge.getStatus().totalTrajectories).toBe(0);
  });
});

describe("Tier 4b Anthropic subscription OAuth", () => {
  it("resolves an anthropic oauth account stored in providers.json as a subscription credential", async () => {
    const home = scratch("omega-tier4b-anthro-");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: home };
    const connectStore = new OmegaConnectStore({ dir: home });
    const providerStore = new OmegaProviderStore({ dir: home, env });
    await providerStore.addAccount({
      providerId: "anthropic",
      label: "Legacy Anthropic OAuth",
      authMethod: "oauth",
      status: "active",
      material: {
        kind: "oauth",
        access: new RedactedSecret("sk-ant-oat01-TIER4Btest9999", "anthropic-oauth")
      }
    });

    const resolved = await resolveConnectBackend({ vendor: "anthropic", store: connectStore, env });
    expect(resolved.ok).toBe(true);
  });
});
