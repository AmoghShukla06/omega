import { evolveCommand } from "./memory-living-command.js";
import { createEvolveSlashCommand } from "./chat/evolve-slash-command.js";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  listActionEpisodes,
  recordActionEpisode,
  type AgentSpec
} from "@omega/core";
import {
  LIVING_BRIEF_MARKER,
  deriveClosedLoopOutcome,
  hydrateAgentWithLivingBrief,
  isLivingLearningEnabled,
  recordClosedLoopActionEpisode
} from "./living-memory-hook.js";

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST = path.resolve(HERE, "../dist/index.js");

const PNG_1X1_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64"
);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runCli(args: readonly string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_DIST, ...args], {
    cwd,
    env: {
      ...process.env,
      OMEGA_NO_UPDATE_CHECK: "1",
      NO_COLOR: "1"
    },
    timeout: 30_000
  });
  return { stdout, stderr };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Wave-12 Living Memory & RSI CLI subprocess wiring", () => {
  it("runs omega memory ingest, brief, doctor, mcp, proxy, and evolve end-to-end as real subprocesses", async () => {
    const dir = await makeTempDir("omega-w12-cli-");
    const storePath = path.join(dir, ".omega", "memory.json");
    const vaultDir = path.join(dir, ".omega", "media-vault");
    const statePath = path.join(dir, ".omega", "evolution-state.json");
    const briefOut = path.join(dir, "OMEGA-MEMORY.md");
    const pngPath = path.join(dir, "architecture-diagram.png");
    const specPath = path.join(dir, "omega.agent.json");

    await writeFile(pngPath, PNG_1X1_BYTES);
    const spec: AgentSpec = {
      id: "agent-rsi-test",
      name: "RSI Test Agent",
      model: "echo",
      instructions: "Complete engineering tasks cleanly.",
      tools: ["search", "read_file"]
    };
    await writeFile(specPath, JSON.stringify(spec, null, 2));

    // Seed a real action episode with a recurring failure so `omega evolve` proposes & gates a real spec improvement.
    const store = new FileMemoryStore(storePath);
    await recordActionEpisode(
      store,
      { scope: "workspace", orgId: "org_w12", workspaceId: "ws_w12", agentId: "agent-rsi-test" },
      {
        goal: "Diagnose flaky search call and recover",
        outcome: "success",
        actions: [
          { tool: "search", status: "error", errorMessage: "timeout_error" },
          { tool: "read_file", status: "ok" }
        ],
        errors: [{ code: "timeout_error", message: "Upstream search timed out", tool: "search" }],
        resolution: "Recovered by falling back to direct file read."
      }
    );

    // 1. omega memory ingest <png>
    const ingestRes = await runCli(
      [
        "memory",
        "ingest",
        pngPath,
        "--scope",
        "workspace",
        "--org",
        "org_w12",
        "--workspace",
        "ws_w12",
        "--store",
        storePath,
        "--vault",
        vaultDir,
        "--json"
      ],
      dir
    );
    const ingestJson = JSON.parse(ingestRes.stdout);
    expect(ingestJson.modality).toBe("image");
    expect(ingestJson.sourceFormat).toBe("png");
    expect(ingestJson.recordIds.length).toBeGreaterThan(0);
    expect(String(ingestJson.artifactRef)).toMatch(/^mmv1:/);

    // 2. omega memory brief
    const briefRes = await runCli(
      [
        "memory",
        "brief",
        "--store",
        storePath,
        "--scope",
        "workspace",
        "--org",
        "org_w12",
        "--workspace",
        "ws_w12",
        "--out",
        briefOut,
        "--json"
      ],
      dir
    );
    const briefJson = JSON.parse(briefRes.stdout);
    expect(briefJson.brief.protocol).toBe("omega-living-brief/v1");
    expect(briefJson.brief.markdown).toContain("# OMEGA-MEMORY");
    const briefDisk = await readFile(briefOut, "utf8");
    expect(briefDisk).toContain("# OMEGA-MEMORY");
    const briefStat = await stat(briefOut);
    expect(briefStat.mode & 0o777).toBe(0o600);

    // 3. omega memory doctor --fix
    const doctorRes = await runCli(
      [
        "memory",
        "doctor",
        "--fix",
        "--store",
        storePath,
        "--scope",
        "workspace",
        "--org",
        "org_w12",
        "--workspace",
        "ws_w12",
        "--json"
      ],
      dir
    );
    const doctorJson = JSON.parse(doctorRes.stdout);
    expect(doctorJson.autoFix).toBe(true);
    expect(typeof doctorJson.report.healthy).toBe("boolean");
    expect(doctorJson.report.totalRecords).toBeGreaterThan(0);

    // 4. omega memory mcp (--list-tools and single JSON-RPC 2.0 request)
    const mcpListRes = await runCli(["memory", "mcp", "--list-tools", "--json"], dir);
    const mcpListJson = JSON.parse(mcpListRes.stdout);
    expect(mcpListJson.tools).toHaveLength(9);

    const mcpReqRes = await runCli(
      [
        "memory",
        "mcp",
        "--store",
        storePath,
        "--request",
        JSON.stringify({ jsonrpc: "2.0", id: 42, method: "tools/list" })
      ],
      dir
    );
    const mcpReqJson = JSON.parse(mcpReqRes.stdout);
    expect(mcpReqJson.id).toBe(42);
    expect(mcpReqJson.result.tools).toHaveLength(9);

    // 5. omega memory proxy --port 0 --check
    const proxyRes = await runCli(
      ["memory", "proxy", "--port", "0", "--check", "--store", storePath, "--json"],
      dir
    );
    const proxyJson = JSON.parse(proxyRes.stdout);
    expect(proxyJson.protocol).toBe("omega-memory-router-proxy/v1");
    expect(proxyJson.port).toBeGreaterThan(0);
    expect(proxyJson.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // 6. omega evolve without --holdout must NOT invent held-out scores or promote/apply
    const noHoldoutRes = await runCli(
      [
        "evolve",
        "--spec",
        specPath,
        "--store",
        storePath,
        "--state",
        statePath,
        "--scope",
        "workspace",
        "--org",
        "org_w12",
        "--workspace",
        "ws_w12",
        "--agent",
        "agent-rsi-test",
        "--apply",
        "--json"
      ],
      dir
    );
    const noHoldoutJson = JSON.parse(noHoldoutRes.stdout);
    expect(noHoldoutJson.proposal.changes.length).toBeGreaterThan(0);
    expect(noHoldoutJson.gate.decision).toBe("not_evaluated");
    expect(noHoldoutJson.gate.comparedTasks).toBe(0);
    expect(noHoldoutJson.cycle.applied).toBe(false);
    const untouchedSpec = JSON.parse(await readFile(specPath, "utf8")) as AgentSpec;
    expect(untouchedSpec.tools).not.toContain("search_fallback");

    // 7. omega evolve --apply WITH an explicit --holdout file evaluates and promotes cleanly
    const holdoutPath = path.join(dir, "holdout.json");
    await writeFile(
      holdoutPath,
      JSON.stringify({
        baseline: {
          "holdout:error-recovery": { passed: false, score: 0.45 },
          "holdout:regression-guard": { passed: true, score: 0.95 }
        },
        candidate: {
          "holdout:error-recovery": { passed: true, score: 0.96 },
          "holdout:regression-guard": { passed: true, score: 0.97 }
        }
      })
    );
    const evolveRes = await runCli(
      [
        "evolve",
        "--spec",
        specPath,
        "--store",
        storePath,
        "--state",
        statePath,
        "--holdout",
        holdoutPath,
        "--scope",
        "workspace",
        "--org",
        "org_w12",
        "--workspace",
        "ws_w12",
        "--agent",
        "agent-rsi-test",
        "--apply",
        "--json"
      ],
      dir
    );
    const evolveJson = JSON.parse(evolveRes.stdout);
    expect(evolveJson.protocol).toBe("omega-evolve/v1");
    expect(evolveJson.episodesAnalyzed).toBeGreaterThanOrEqual(1);
    expect(evolveJson.proposal.changes.length).toBeGreaterThan(0);
    expect(evolveJson.gate.decision).toBe("promote");
    expect(evolveJson.cycle.applied).toBe(true);

    const stateStat = await stat(statePath);
    expect(stateStat.mode & 0o777).toBe(0o600);
    const updatedSpec = JSON.parse(await readFile(specPath, "utf8")) as AgentSpec;
    expect(updatedSpec.tools).toContain("search_fallback");

    // Verify `omega memory evolve --dry-run` alias works identically and never prints Gate: promote without --holdout
    const memEvolveRes = await runCli(
      [
        "memory",
        "evolve",
        "--spec",
        specPath,
        "--store",
        storePath,
        "--state",
        statePath,
        "--scope",
        "workspace",
        "--org",
        "org_w12",
        "--workspace",
        "ws_w12",
        "--dry-run",
        "--json"
      ],
      dir
    );
    const memEvolveJson = JSON.parse(memEvolveRes.stdout);
    expect(memEvolveJson.protocol).toBe("omega-evolve/v1");
    expect(memEvolveJson.cycle.dryRun).toBe(true);
    expect(memEvolveJson.gate.decision).toBe("not_evaluated");
    expect(memEvolveJson.gate.comparedTasks).toBe(0);

    // Human text output on a 0-change empty store never prints "Gate: promote"
    const emptyStore = path.join(dir, ".omega", "empty-memory.json");
    const zeroTextRes = await runCli(
      [
        "evolve",
        "--spec",
        specPath,
        "--store",
        emptyStore,
        "--state",
        statePath,
        "--dry-run"
      ],
      dir
    );
    expect(zeroTextRes.stdout).toContain("0 change(s) (no_op)");
    expect(zeroTextRes.stdout).toContain("Gate:         not_evaluated");
    expect(zeroTextRes.stdout).not.toContain("Gate:         promote");
  }, 60_000);

  it("wires default-on closed-loop Action Episode + Wake-Up Brief in omega run and respects --no-learning", async () => {
    const dir = await makeTempDir("omega-w12-run-hook-");
    const specPath = path.join(dir, "omega.agent.json");
    const storeOn = path.join(dir, "mem-on.json");
    const storeOff = path.join(dir, "mem-off.json");

    await writeFile(
      specPath,
      JSON.stringify({
        id: "agent-hook-test",
        name: "Hook Test Agent",
        model: "echo",
        instructions: "Echo cleanly."
      })
    );

    // Default-on run with --memory-store records an ActionEpisode automatically.
    await runCli(
      [
        "run",
        "--spec",
        specPath,
        "--input",
        "verify living episode capture",
        "--memory-store",
        storeOn,
        "--no-learned-skills",
        "--no-route-policy",
        "--no-context-repair-policy"
      ],
      dir
    );
    const workspaceId = path.basename(dir);
    const episodesOn = await listActionEpisodes(new FileMemoryStore(storeOn), {
      scope: "workspace",
      workspaceId,
      agentId: "agent-hook-test",
      strict: false
    });
    expect(episodesOn.length).toBeGreaterThanOrEqual(1);
    expect(episodesOn[0]!.goal).toContain("verify living episode capture");

    // Opt-out control with --no-learning records ZERO episodes.
    await runCli(
      [
        "run",
        "--spec",
        specPath,
        "--input",
        "verify no learning opt out",
        "--memory-store",
        storeOff,
        "--no-learning",
        "--no-learned-skills",
        "--no-route-policy",
        "--no-context-repair-policy"
      ],
      dir
    );
    const episodesOff = await listActionEpisodes(new FileMemoryStore(storeOff), {
      scope: "workspace",
      workspaceId,
      agentId: "agent-hook-test",
      strict: false
    });
    expect(episodesOff).toHaveLength(0);
  }, 30_000);
});

describe("living-memory-hook unit controls", () => {
  it("hydrates Living Wake-Up Brief only when enabled and living memories exist, and respects --no-learning", async () => {
    expect(isLivingLearningEnabled(["run"], {})).toBe(true);
    expect(isLivingLearningEnabled(["run", "--no-learning"], {})).toBe(false);
    expect(isLivingLearningEnabled(["run", "--learning", "off"], {})).toBe(false);
    expect(isLivingLearningEnabled(["run"], { OMEGA_NO_LIVING_LEARNING: "1" })).toBe(false);

    const store = new InMemoryMemoryStore();
    const tenant = { scope: "workspace" as const, orgId: "org1", workspaceId: "ws1", agentId: "ag1" };
    const spec: AgentSpec = {
      id: "ag1",
      name: "Agent 1",
      model: "echo",
      instructions: "Base prompt."
    };

    // Empty store => no injection
    const emptyHydrated = await hydrateAgentWithLivingBrief({
      agent: spec,
      memory: store,
      tenant,
      enabled: true
    });
    expect(emptyHydrated.injected).toBe(false);
    expect(emptyHydrated.agent.instructions).toBe("Base prompt.");

    // Record a closed-loop episode with recovery => distills playbook and populates brief
    const rec = await recordClosedLoopActionEpisode({
      memory: store,
      tenant,
      enabled: true,
      task: "Fix broken migration",
      agentId: "ag1",
      outcome: "success",
      summary: "Applied schema lock retry and passed migration.",
      traceEvents: [
        { kind: "tool.failed", toolName: "db_migrate", error: "lock_timeout" } as never,
        { kind: "tool.completed", toolName: "db_migrate", ok: true } as never
      ]
    });
    expect(rec.recorded).toBe(true);

    // Now hydration injects OMEGA-MEMORY.md brief when enabled
    const hydrated = await hydrateAgentWithLivingBrief({
      agent: spec,
      memory: store,
      tenant,
      enabled: true
    });
    expect(hydrated.injected).toBe(true);
    expect(hydrated.agent.instructions).toContain(LIVING_BRIEF_MARKER);
    expect(hydrated.agent.instructions).toContain("# OMEGA-MEMORY");

    // Disabled => no injection & no recording
    const disabledHydrated = await hydrateAgentWithLivingBrief({
      agent: spec,
      memory: store,
      tenant,
      enabled: false
    });
    expect(disabledHydrated.injected).toBe(false);

    const disabledRec = await recordClosedLoopActionEpisode({
      memory: store,
      tenant,
      enabled: false,
      task: "Ignored task",
      agentId: "ag1",
      outcome: "success"
    });
    expect(disabledRec.recorded).toBe(false);
  });

  it("captures failed runtime tool.finished trace events and toolResults honestly", async () => {
    const store = new InMemoryMemoryStore();
    const tenant = { scope: "workspace" as const, workspaceId: "ws-fail", agentId: "ag-fail", strict: false };
    const traceEvents = [
      {
        id: "ev1",
        traceId: "tr1",
        runId: "run1",
        timestamp: "2026-12-11T00:00:00Z",
        kind: "tool.finished",
        data: { name: "file_read", callId: "c1", ok: false, error: "ENOENT: missing a.txt" }
      },
      {
        id: "ev2",
        traceId: "tr1",
        runId: "run1",
        timestamp: "2026-12-11T00:00:01Z",
        kind: "tool.finished",
        data: { name: "file_read", callId: "c2", ok: false, error: "ENOENT: missing b.txt" }
      }
    ] as never;

    const outcome = deriveClosedLoopOutcome(undefined, traceEvents);
    expect(outcome).toBe("failure");

    const rec = await recordClosedLoopActionEpisode({
      memory: store,
      tenant,
      enabled: true,
      task: "Read two missing files",
      agentId: "ag-fail",
      outcome,
      summary: "Could not find files",
      traceEvents
    });
    expect(rec.recorded).toBe(true);

    const episodes = await listActionEpisodes(store, tenant, { limit: 10 });
    expect(episodes).toHaveLength(1);
    expect(episodes[0]!.outcome).toBe("failure");
    expect(episodes[0]!.actions).toEqual([
      expect.objectContaining({ tool: "file_read", status: "error", errorMessage: "ENOENT: missing a.txt" }),
      expect.objectContaining({ tool: "file_read", status: "error", errorMessage: "ENOENT: missing b.txt" })
    ]);
    expect(episodes[0]!.errors).toHaveLength(2);
    expect(episodes[0]!.errors[0]).toMatchObject({ code: "tool_failure", tool: "file_read" });

    // Also falls back to settled toolResults when traceEvents are absent
    const fallbackOutcome = deriveClosedLoopOutcome([
      { name: "file_read", ok: false, error: "EACCES" }
    ]);
    expect(fallbackOutcome).toBe("failure");
    await recordClosedLoopActionEpisode({
      memory: store,
      tenant,
      enabled: true,
      task: "Read restricted file",
      agentId: "ag-fail",
      outcome: fallbackOutcome,
      toolResults: [{ name: "file_read", ok: false, error: "EACCES" }]
    });
    const allEpisodes = await listActionEpisodes(store, tenant, { limit: 10 });
    expect(allEpisodes.some((ep) => ep.errors.some((e) => e.tool === "file_read" && e.message === "EACCES"))).toBe(true);
  });

  it("lists every record that /evolve --apply writes (including dream lessons) in /evolve --dry-run preview", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-evolve-preview-parity-"));
    try {
      const storePath = path.join(dir, "chat-memory.json");
      const store = new FileMemoryStore(storePath);
      const workspaceId = "ws-evolve-parity";
      const agentId = "agent-evolve-parity";

      await store.put({
        scope: "workspace",
        workspaceId,
        agentId,
        sessionId: "sess-a",
        kind: "semantic",
        content: "Keep pantry inventory updated every Monday morning.",
        tags: ["pantry"],
        importance: 0.85
      });
      await store.put({
        scope: "workspace",
        workspaceId,
        agentId,
        sessionId: "sess-b",
        kind: "semantic",
        content: "Store pears in the cool pantry shelf.",
        tags: ["pantry"],
        importance: 0.85
      });

      const beforeIds = new Set((await store.list()).map((r) => r.id));
      let dryOut = "";
      let dryTextOut = "";
      const makeCmd = (sink: (s: string) => void) =>
        createEvolveSlashCommand({
          memory: store,
          getAgentSpec: () => ({ id: agentId, name: "Parity Agent", model: "echo", instructions: "Help." }) as never,
          workspaceId,
          json: false,
          io: {
            stdout: { write: (chunk: string) => { sink(chunk); return true; } } as never,

            stdin: process.stdin
          }
        });

      await makeCmd((s) => { dryOut += s; }).run("/evolve --dry-run --json", {} as never);
      await makeCmd((s) => { dryTextOut += s; }).run("/evolve --dry-run", {} as never);

      const afterDryIds = new Set((await store.list()).map((r) => r.id));
      expect([...afterDryIds].sort()).toEqual([...beforeIds].sort());

      const dryPayload = JSON.parse(dryOut) as {
        dryRun: boolean;
        plannedWrites: Array<{ source: string; action: string; kind: string; scope: string; summary: string; contentPreview?: string }>;
      };
      expect(dryPayload.dryRun).toBe(true);
      expect(dryPayload.plannedWrites.length).toBeGreaterThanOrEqual(1);
      expect(dryPayload.plannedWrites.some((w) => w.source === "dream" && w.action === "added")).toBe(true);
      expect(dryTextOut).toContain("Planned writes");
      expect(dryTextOut).toContain("[dream:added]");

      await makeCmd(() => {}).run("/evolve --apply --json", {} as never);
      const afterApplyRecords = await store.list();
      const addedRecords = afterApplyRecords.filter((r) => !beforeIds.has(r.id));
      expect(addedRecords.length).toBeGreaterThanOrEqual(1);

      const plannedAdded = dryPayload.plannedWrites.filter((w) => w.action === "added");
      expect(plannedAdded.length).toBe(addedRecords.length);
      for (const added of addedRecords) {
        expect(
          plannedAdded.some(
            (w) =>
              w.scope === added.scope &&
              (w.contentPreview === undefined || added.content.includes(w.contentPreview.replace(/\.\.\.$/, "")))
          )
        ).toBe(true);
      }

      const storePath2 = path.join(dir, "cli-evolve-memory.json");
      const store2 = new FileMemoryStore(storePath2);
      await store2.put({
        scope: "workspace",
        workspaceId,
        agentId,
        sessionId: "sess-1",
        kind: "semantic",
        content: "Archive invoices in quarterly folders.",
        tags: ["ops"],
        importance: 0.85
      });
      await store2.put({
        scope: "workspace",
        workspaceId,
        agentId,
        sessionId: "sess-2",
        kind: "semantic",
        content: "Label invoices with vendor and fiscal quarter.",
        tags: ["ops"],
        importance: 0.85
      });
      let cliDryOut = "";
      const rc = await evolveCommand(
        ["--store", storePath2, "--workspace-id", workspaceId, "--agent-id", agentId, "--dry-run", "--json"],
        { stdout: { write: (s: string) => { cliDryOut += s; return true; } } }
      );
      expect(rc).toBe(0);
      const cliDryPayload = JSON.parse(cliDryOut) as { plannedWrites: Array<{ source: string; action: string }> };
      expect(cliDryPayload.plannedWrites.some((w) => w.source === "dream" && w.action === "added")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
