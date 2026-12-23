import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "@omega/core";
import { memoryCommand } from "./memory-command.js";
import { createDreamSlashCommand } from "./chat/dream-slash-command.js";
import { resolveTuiSlash } from "./chat/tui/slash.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-cli-dream-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function captureIo() {
  let out = "";
  return {
    io: {
      stdout: {
        write(chunk: string) {
          out += chunk;
          return true;
        }
      },
      stdin: (async function* () {})()
    },
    output: () => out
  };
}

describe("omega memory dream CLI & TUI /dream slash command", () => {
  it("runs dry-run, live dream, schedule, status, history, and rollback via CLI", async () => {
    const dir = await makeTempDir();
    const storeFile = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storeFile);
    await store.put({
      scope: "workspace",
      workspaceId: "ws_cli",
      kind: "episodic",
      content: "CI pipeline runs vitest and typecheck on every pull request",
      tags: ["ci", "vitest"],
      importance: 0.65,
      sessionId: "sess_a"
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_cli",
      kind: "episodic",
      content: "CI pipeline checks vitest suite and build before merging",
      tags: ["ci", "vitest"],
      importance: 0.7,
      sessionId: "sess_b"
    });

    // 1. Dry-run preview
    const dryCap = captureIo();
    const dryCode = await memoryCommand(
      ["dream", "run", "--store", storeFile, "--dry-run", "--max-cost", "0.5", "--json"],
      dryCap.io
    );
    expect(dryCode).toBe(0);
    const dryJson = JSON.parse(dryCap.output()) as { status: string; dryRun: boolean; metrics: { episodesMerged: number } };
    expect(dryJson.status).toBe("dry_run");
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.metrics.episodesMerged).toBe(2);

    // 2. Live dream run
    const liveCap = captureIo();
    const liveCode = await memoryCommand(
      ["dream", "run", "--store", storeFile, "--max-cost", "0.5", "--json"],
      liveCap.io
    );
    expect(liveCode).toBe(0);
    const liveJson = JSON.parse(liveCap.output()) as { dreamId: string; status: string; reversible: boolean };
    expect(liveJson.status).toBe("applied");
    expect(liveJson.reversible).toBe(true);

    // 3. Schedule configure
    const schedCap = captureIo();
    const schedCode = await memoryCommand(
      ["dream", "schedule", "--store", storeFile, "--cron", "0 3 * * *", "--idle-after", "45m", "--max-cost", "0.3", "--json"],
      schedCap.io
    );
    expect(schedCode).toBe(0);
    const schedJson = JSON.parse(schedCap.output()) as { schedule: { enabled: boolean; cron: string; idleAfterMs: number; maxCostUsd: number } };
    expect(schedJson.schedule.enabled).toBe(true);
    expect(schedJson.schedule.cron).toBe("0 3 * * *");
    expect(schedJson.schedule.idleAfterMs).toBe(45 * 60 * 1000);
    expect(schedJson.schedule.maxCostUsd).toBe(0.3);

    // 4. Status
    const statusCap = captureIo();
    expect(await memoryCommand(["dream", "status", "--store", storeFile, "--json"], statusCap.io)).toBe(0);
    const statusJson = JSON.parse(statusCap.output()) as { totalDreams: number; schedule: { enabled: boolean } };
    expect(statusJson.totalDreams).toBe(1); // the live run; a dry run records no cycle
    expect(statusJson.schedule.enabled).toBe(true);

    // 5. History
    const histCap = captureIo();
    expect(await memoryCommand(["dream", "history", "--store", storeFile, "--json"], histCap.io)).toBe(0);
    const histJson = JSON.parse(histCap.output()) as { items: Array<{ dreamId: string }> };
    expect(histJson.items.some((i) => i.dreamId === liveJson.dreamId)).toBe(true);

    // 6. Rollback
    const rbCap = captureIo();
    expect(await memoryCommand(["dream", "rollback", liveJson.dreamId, "--store", storeFile, "--json"], rbCap.io)).toBe(0);
    const rbJson = JSON.parse(rbCap.output()) as { restored: boolean; byteExact: boolean; restoredRecordCount: number };
    expect(rbJson.restored).toBe(true);
    expect(rbJson.byteExact).toBe(true);
    expect(rbJson.restoredRecordCount).toBe(2);
  });

  it("wires TUI /dream slash command for preview, run, history, and rollback", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: "ws_tui",
      kind: "episodic",
      content: "TUI slash command tests use vitest runner",
      tags: ["tui", "vitest"],
      importance: 0.6,
      sessionId: "t1"
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_tui",
      kind: "episodic",
      content: "TUI slash command handlers return deterministic output under vitest",
      tags: ["tui", "vitest"],
      importance: 0.7,
      sessionId: "t2"
    });

    // TUI slash resolver routes /dream cleanly via passthrough to the backend slash handler
    expect(resolveTuiSlash("/dream --dry-run")).toEqual({ kind: "passthrough", text: "/dream --dry-run" });

    let written = "";
    const cmd = createDreamSlashCommand({
      memory: store,
      json: false,
      io: {
        stdout: { write: (chunk: string) => { written += chunk; return true; } },
        stderr: { write: () => true },
        stdin: (async function* () {})()
      } as unknown as Parameters<typeof createDreamSlashCommand>[0]["io"]
    });

    await cmd.run("/dream --dry-run", {});
    expect(written).toContain("Dream preview");
    expect(written).toContain("Episodes merged:");

    written = "";
    await cmd.run("/dream --json", {});
    const receipt = JSON.parse(written) as { dreamId: string; status: string };
    expect(receipt.status).toBe("applied");

    written = "";
    await cmd.run(`/dream rollback ${receipt.dreamId}`, {});
    expect(written).toContain("Rolled back dream");
    expect(written).toContain("byte-exact=true");
  });
});
