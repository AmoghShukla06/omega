import { describe, expect, it } from "vitest";
import {
  aggregateProcesses,
  LANE_STALL_NOTICE_MS,
  mcpLifecycleStatus,
  normalizeStatus,
  processStatusGlyph,
  summarizeProcesses,
  type ProcessSnapshot,
  type RunningProcess
} from "./process-registry.js";

describe("normalizeStatus (5-value source → 4-value display seam)", () => {
  it("maps running/active/pending → running", () => {
    expect(normalizeStatus("running")).toBe("running");
    expect(normalizeStatus("active")).toBe("running");
    expect(normalizeStatus("pending")).toBe("running");
  });
  it("maps done/ok/completed/success → done", () => {
    expect(normalizeStatus("done")).toBe("done");
    expect(normalizeStatus("ok")).toBe("done");
    expect(normalizeStatus("completed")).toBe("done");
    expect(normalizeStatus("success")).toBe("done");
  });
  it("maps failed AND the runtime's cancelled (and unknowns) → failed", () => {
    expect(normalizeStatus("failed")).toBe("failed");
    expect(normalizeStatus("cancelled")).toBe("failed");
    expect(normalizeStatus("kaboom")).toBe("failed");
  });
  it("keeps stale as its OWN status — resumable, not failed (W2-05)", () => {
    expect(normalizeStatus("stale")).toBe("stale");
  });
  it("keeps a parked workflow as waiting", () => {
    expect(normalizeStatus("waiting")).toBe("waiting");
  });
  it("treats missing/empty status as a still-running job", () => {
    expect(normalizeStatus(undefined)).toBe("running");
  });
});

describe("processStatusGlyph (W2-05 — stale ≠ failed glyphs)", () => {
  it("stale wears ↻ (resumable), never the failure ✗", () => {
    expect(processStatusGlyph("stale")).toBe("↻");
    expect(processStatusGlyph("waiting")).toBe("…");
    expect(processStatusGlyph("failed")).toBe("✗");
    expect(processStatusGlyph("done")).toBe("✓");
    expect(processStatusGlyph("running")).toBe("⟳");
  });
});

describe("stale background lanes (W2-05)", () => {
  it("a stale lane renders status 'stale' with the real resume command in its detail", () => {
    const list = aggregateProcesses({
      backgroundTasks: [{ id: "bg-7", label: "long refactor", state: "stale", detail: "code-worker" }]
    });
    const row = list.find((p) => p.id === "bg-7");
    expect(row?.status).toBe("stale");
    expect(row?.detail).toBe("code-worker · resumable — /resume-task bg-7");
  });

  it("a stale lane without a source detail still gets the resume hint", () => {
    const list = aggregateProcesses({
      backgroundTasks: [{ id: "bg-8", label: "orphaned lane", state: "stale" }]
    });
    expect(list.find((p) => p.id === "bg-8")?.detail).toBe("resumable — /resume-task bg-8");
  });

  it("shows a reply-wait lane as waiting instead of failed or running", () => {
    const row = aggregateProcesses({
      backgroundTasks: [{ id: "bg-9", label: "saved workflow", state: "waiting", detail: "workflow" }]
    })[0];
    expect(row).toMatchObject({ status: "waiting", detail: "workflow · waiting for reply" });
    expect(summarizeProcesses([row!]).running).toBe(1);
  });

  it("stale sorts after done but before failed", () => {
    const list = aggregateProcesses({
      backgroundTasks: [
        { id: "f", label: "f", state: "failed" },
        { id: "s", label: "s", state: "stale" },
        { id: "d", label: "d", state: "done" },
        { id: "r", label: "r", state: "running" }
      ]
    });
    expect(list.map((p) => p.id)).toEqual(["r", "d", "s", "f"]);
  });

  it("carries the shared child status into process and tray-ready detail", () => {
    const [row] = aggregateProcesses({
      backgroundTasks: [{
        id: "bg-input",
        label: "review draft",
        state: "running",
        childStatus: { state: "waiting_for_input", reasonCode: "approval_required" },
      }],
    });
    expect(row).toMatchObject({
      childStatus: { state: "waiting_for_input", reasonCode: "approval_required" },
      detail: "waiting for input [approval_required]",
    });
  });
});

describe("aggregateProcesses (normalize a mixed snapshot)", () => {
  it("normalizes background tasks + a society + an mcp server into a sorted RunningProcess[]", () => {
    const snapshot: ProcessSnapshot = {
      backgroundTasks: [
        { id: "bt-done", label: "refactor auth module", state: "done", startedAt: "2026-06-24T10:00:00Z" },
        { id: "bt-run", label: "write integration tests", state: "running", startedAt: "2026-06-24T10:05:00Z", detail: "code-worker" },
        { id: "bt-cxl", label: "stale build job", state: "cancelled" }
      ],
      societyActive: true,
      societyLabel: "research the X market",
      mcpServers: ["filesystem", "github"]
    };

    const list = aggregateProcesses(snapshot);

    // 3 background tasks + 1 society + 2 mcp = 6 rows.
    expect(list).toHaveLength(6);

    // cancelled was mapped into the display domain (no leaked 5-value status).
    const cancelled = list.find((p) => p.id === "bt-cxl");
    expect(cancelled?.status).toBe("failed");

    // society + mcp rows synthesized.
    expect(list.find((p) => p.kind === "society")?.label).toBe("research the X market");
    expect(list.filter((p) => p.kind === "mcp").map((p) => p.label)).toEqual(["filesystem", "github"]);

    // Deterministic order: ALL running rows precede the done row which precedes the failed row.
    const statuses = list.map((p) => p.status);
    const firstDone = statuses.indexOf("done");
    const firstFailed = statuses.indexOf("failed");
    const lastRunning = statuses.lastIndexOf("running");
    expect(lastRunning).toBeLessThan(firstDone); // running first
    expect(firstDone).toBeLessThan(firstFailed); // then done, then failed

    // Running block is kind-ordered (background-task before society before mcp).
    const runningKinds = list.filter((p) => p.status === "running").map((p) => p.kind);
    expect(runningKinds).toEqual(["background-task", "society", "mcp", "mcp"]);

    // Exact head/tail pins the total order.
    expect(list[0]?.id).toBe("bt-run");
    expect(list[list.length - 1]?.id).toBe("bt-cxl");

    // exactOptionalPropertyTypes seam: a task without startedAt/detail simply omits the keys.
    expect("startedAt" in cancelled!).toBe(false);
    expect("detail" in cancelled!).toBe(false);
  });

  it("includes shell jobs and scheduled jobs, mapping their state", () => {
    const list = aggregateProcesses({
      shellJobs: [{ id: "sh1", command: "npm run build", startedAt: "2026-06-24T11:00:00Z" }],
      scheduled: [{ id: "sc1", label: "nightly eval", state: "running", nextRunAt: "02:00" }]
    });
    expect(list.find((p) => p.kind === "shell")?.label).toBe("npm run build");
    expect(list.find((p) => p.kind === "shell")?.status).toBe("running"); // no state → running
    expect("detail" in list.find((p) => p.kind === "shell")!).toBe(false);
    // A seam-supplied detail (where the command came from: `!` shell vs this turn's shell tool) is kept.
    const withDetail = aggregateProcesses({ shellJobs: [{ id: "qs-1", command: "sleep 6", detail: "! shell" }] });
    expect(withDetail[0]).toMatchObject({ id: "qs-1", kind: "shell", label: "sleep 6", status: "running", detail: "! shell" });
    const scheduled = list.find((p) => p.kind === "scheduled");
    expect(scheduled?.label).toBe("nightly eval");
    expect(scheduled?.detail).toBe("next 02:00");
  });

  it("returns an empty list for an empty snapshot (minimal session)", () => {
    expect(aggregateProcesses({})).toEqual([]);
  });

  // W1-09 — the seam passes per-SERVER bridge diagnostics, not per-tool names: an imported server is
  // one running row with its live tool count; an unavailable one is a failed row carrying the reason.
  it("renders per-server MCP bridge truth: imported + tool count vs unavailable + reason", () => {
    const list = aggregateProcesses({
      mcpServers: [
        { name: "notion", status: "imported", toolCount: 12 },
        { name: "github", status: "unavailable", error: "spawn npx ENOENT" },
        { name: "linear", status: "unavailable" }
      ]
    });
    expect(list).toHaveLength(3); // one row per SERVER (never per tool)

    const notion = list.find((p) => p.id === "mcp:notion");
    expect(notion?.status).toBe("running");
    expect(notion?.detail).toBe("12 tools · imported");

    const github = list.find((p) => p.id === "mcp:github");
    expect(github?.status).toBe("failed");
    expect(github?.detail).toBe("unavailable (spawn npx ENOENT)");

    // No error text → plain unavailable (no empty parens).
    expect(list.find((p) => p.id === "mcp:linear")?.detail).toBe("unavailable");
  });

  it("pluralizes the tool count and honors a seam-supplied detail override", () => {
    const list = aggregateProcesses({
      mcpServers: [
        { name: "solo", status: "imported", toolCount: 1 },
        { name: "muted", status: "unavailable", detail: "unloaded — /mcp enable muted re-loads it" }
      ]
    });
    expect(list.find((p) => p.id === "mcp:solo")?.detail).toBe("1 tool · imported");
    const muted = list.find((p) => p.id === "mcp:muted");
    expect(muted?.status).toBe("failed");
    expect(muted?.detail).toBe("unloaded — /mcp enable muted re-loads it");
  });

  it("W3-03: a supervised lifecycle supersedes the coarse bridge status and renders per-server truth", () => {
    const list = aggregateProcesses({
      mcpServers: [
        { name: "ready1", status: "imported", toolCount: 12, lifecycle: "ready" },
        { name: "deg", status: "imported", toolCount: 12, lifecycle: "degraded", retryAfterSeconds: 4, error: "connection refused" },
        { name: "restart", status: "unavailable", lifecycle: "restarting", toolCount: 12, retryAfterSeconds: 2 },
        { name: "dead1", status: "unavailable", lifecycle: "dead", retryAfterSeconds: 57, error: "spawn ENOENT" }
      ]
    });
    const ready = list.find((p) => p.id === "mcp:ready1");
    expect(ready?.status).toBe("running");
    expect(ready?.detail).toBe("ready · 12 tools");

    const deg = list.find((p) => p.id === "mcp:deg");
    expect(deg?.status).toBe("running"); // degraded is still a live process
    expect(deg?.detail).toBe("degraded · 12 tools · retry in 4s · connection refused");

    const restart = list.find((p) => p.id === "mcp:restart");
    expect(restart?.status).toBe("running");
    expect(restart?.detail).toBe("restarting · 12 tools · retry in 2s");

    const dead = list.find((p) => p.id === "mcp:dead1");
    expect(dead?.status).toBe("failed"); // only a tripped breaker reads failed
    expect(dead?.detail).toBe("dead · breaker open — do not retry for 57s · spawn ENOENT");
  });

  it("W3-03: a dead server past its cooldown says a retry is permitted; a seam detail override still wins", () => {
    const list = aggregateProcesses({
      mcpServers: [
        { name: "cooled", status: "unavailable", lifecycle: "dead", retryAfterSeconds: 0 },
        { name: "custom", status: "imported", lifecycle: "ready", toolCount: 1, detail: "hand-written override" }
      ]
    });
    expect(list.find((p) => p.id === "mcp:cooled")?.detail).toBe("dead · breaker cooldown elapsed — retry permitted");
    expect(list.find((p) => p.id === "mcp:custom")?.detail).toBe("hand-written override");
  });

  it("W3-03: mcpLifecycleStatus maps only dead → failed", () => {
    expect(mcpLifecycleStatus("starting")).toBe("running");
    expect(mcpLifecycleStatus("ready")).toBe("running");
    expect(mcpLifecycleStatus("degraded")).toBe("running");
    expect(mcpLifecycleStatus("restarting")).toBe("running");
    expect(mcpLifecycleStatus("dead")).toBe("failed");
  });

  it("keeps accepting legacy bare-string MCP entries as connected running rows", () => {
    const list = aggregateProcesses({ mcpServers: ["filesystem"] });
    expect(list).toEqual([
      { id: "mcp:filesystem", kind: "mcp", label: "filesystem", status: "running", detail: "connected" }
    ]);
  });

  it("is deterministic — same snapshot, same order, regardless of equal-status id order", () => {
    const snap: ProcessSnapshot = {
      backgroundTasks: [
        { id: "z", label: "z task", state: "running" },
        { id: "a", label: "a task", state: "running" }
      ]
    };
    expect(aggregateProcesses(snap).map((p) => p.id)).toEqual(["a", "z"]); // id tiebreak
  });
});

describe("background lane liveness", () => {
  it("marks a running lane stalled after its heartbeat goes quiet and keeps its last tool", () => {
    const now = Date.parse("2026-06-24T10:10:00Z");
    const list = aggregateProcesses({
      now,
      backgroundTasks: [{
        id: "bg-live",
        label: "inspect the repo",
        state: "running",
        heartbeatAt: new Date(now - LANE_STALL_NOTICE_MS - 1_000).toISOString(),
        lastTool: "read_file",
        inputTokens: 120,
        outputTokens: 80,
      }],
    });
    expect(list[0]).toMatchObject({
      id: "bg-live",
      status: "running",
      stalled: true,
      lastActivityAt: now - LANE_STALL_NOTICE_MS - 1_000,
      detail: "using read_file · ~200 tokens · no progress for 5m 01s",
    });
  });

  it("does not call a recently heartbeating lane stalled", () => {
    const now = Date.parse("2026-06-24T10:10:00Z");
    const list = aggregateProcesses({
      now,
      backgroundTasks: [{
        id: "bg-fresh",
        label: "inspect the repo",
        state: "running",
        heartbeatAt: new Date(now - LANE_STALL_NOTICE_MS + 1_000).toISOString(),
      }],
    });
    expect(list[0]?.stalled).toBeUndefined();
  });
});

describe("summarizeProcesses", () => {
  it("counts total, running, and a zero-filled per-kind breakdown", () => {
    const list: readonly RunningProcess[] = [
      { id: "1", kind: "background-task", label: "a", status: "running" },
      { id: "2", kind: "background-task", label: "b", status: "done" },
      { id: "3", kind: "society", label: "c", status: "running" },
      { id: "mcp:x", kind: "mcp", label: "x", status: "running" }
    ];
    const summary = summarizeProcesses(list);
    expect(summary.total).toBe(4);
    expect(summary.running).toBe(3);
    expect(summary.byKind).toEqual({
      "background-task": 2,
      society: 1,
      shell: 0,
      scheduled: 0,
      mcp: 1
    });
  });

  it("summarizes an empty list", () => {
    expect(summarizeProcesses([])).toEqual({
      total: 0,
      running: 0,
      byKind: { "background-task": 0, society: 0, shell: 0, scheduled: 0, mcp: 0 }
    });
  });
});
