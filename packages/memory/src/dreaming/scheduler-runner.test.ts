import { writeFileSync } from "node:fs";
import fsPromises, { mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { DreamingEngine } from "./engine.js";
import { DreamScheduler } from "./scheduler.js";
import { OMEGA_MEMORY_DREAMING_PROTOCOL, type DreamReceipt } from "./types.js";

const tempDirs: string[] = [];

async function makeStateDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function seedEpisodes(store: InMemoryMemoryStore): Promise<void> {
  await store.put({
    scope: "workspace",
    workspaceId: "ws_dream_runner",
    kind: "episodic",
    content: "Deployment failed because REDIS_URL missed TLS mode; fixed by enabling rediss://.",
    tags: ["redis", "deploy"],
    importance: 0.7
  });
  await store.put({
    scope: "workspace",
    workspaceId: "ws_dream_runner",
    kind: "episodic",
    content: "Redis connection timed out until TLS rediss:// was enabled in production.",
    tags: ["redis", "deploy"],
    importance: 0.8
  });
}

describe("C0125: DreamScheduler background timer runner (fake clock & deterministic ticks)", () => {
  it("fires idle-time dreaming automatically via start() timer, respects activity resets, and stops cleanly", async () => {
    vi.useFakeTimers();
    const startTime = Date.parse("2026-12-10T10:00:00.000Z");
    vi.setSystemTime(startTime);

    const stateDir = await makeStateDir("omega-dream-idle-");
    const store = new InMemoryMemoryStore();
    await seedEpisodes(store);
    const engine = new DreamingEngine({ store, stateDir });
    const completed: Array<{ readonly reason: "cron" | "idle"; readonly receipt: DreamReceipt }> = [];

    const scheduler = new DreamScheduler({
      engine,
      pollIntervalMs: 10_000,
      now: () => new Date(Date.now()).toISOString(),
      initialConfig: {
        enabled: true,
        cron: "0 3 * * *",
        idleAfterMs: 30_000
      },
      onDreamCompleted: (entry) => completed.push(entry)
    });

    scheduler.start();
    expect(scheduler.isRunning()).toBe(true);

    // After 20s, not yet idle for 30s; record activity to reset idle timer.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(completed).toHaveLength(0);
    scheduler.recordActivity();

    // Another 20s after activity -> still not due (only 20s idle since reset).
    await vi.advanceTimersByTimeAsync(20_000);
    expect(completed).toHaveLength(0);

    // Another 10s -> now 30s idle since activity -> fires exactly once!
    await vi.advanceTimersByTimeAsync(10_000);
    await scheduler.waitForInflight();
    expect(completed).toHaveLength(1);
    expect(completed[0]?.reason).toBe("idle");
    expect(completed[0]?.receipt.status).toBe("applied");
    expect(completed[0]?.receipt.trigger).toBe("idle");

    // Next tick (10s later) must NOT immediately re-fire (cooldown active).
    await vi.advanceTimersByTimeAsync(10_000);
    await scheduler.waitForInflight();
    expect(completed).toHaveLength(1);

    // Stopping scheduler halts any further dreams even after a full hour.
    scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(completed).toHaveLength(1);

    // Persisted receipt is visible in engine history.
    const history = await engine.history({ limit: 10, includeUndo: false });
    expect(history.some((r) => r.dreamId === completed[0]?.receipt.dreamId)).toBe(true);
  });

  it("fires scheduled nightly UTC cron dreaming via start() timer when clock crosses cron boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-10T02:58:00.000Z"));

    const stateDir = await makeStateDir("omega-dream-cron-");
    const store = new InMemoryMemoryStore();
    await seedEpisodes(store);
    const engine = new DreamingEngine({ store, stateDir });
    const completed: Array<{ readonly reason: "cron" | "idle"; readonly receipt: DreamReceipt }> = [];

    const scheduler = new DreamScheduler({
      engine,
      pollIntervalMs: 30_000,
      now: () => new Date(Date.now()).toISOString(),
      initialConfig: {
        enabled: true,
        cron: "0 3 * * *",
        idleAfterMs: 0 // disable idle trigger so ONLY cron fires
      },
      onDreamCompleted: (entry) => completed.push(entry)
    });

    scheduler.start();
    try {
      // At 02:59:30 -> still before 03:00:00 UTC.
      await vi.advanceTimersByTimeAsync(90_000);
      expect(completed).toHaveLength(0);

      // Crossing 03:00:00 UTC triggers the cron dream cycle!
      await vi.advanceTimersByTimeAsync(30_000);
      await scheduler.waitForInflight();
      expect(completed).toHaveLength(1);
      expect(completed[0]?.reason).toBe("cron");
      expect(completed[0]?.receipt.trigger).toBe("cron");
      expect(completed[0]?.receipt.status).toBe("applied");

      const status = await scheduler.status();
      expect(status.nextCronRunAt).toBe("2026-12-11T03:00:00.000Z");
    } finally {
      scheduler.stop();
    }
  });

  it("reloads externally updated schedule config from disk on tick so CLI `schedule --enable` activates a running daemon", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-10T12:00:00.000Z"));

    const stateDir = await makeStateDir("omega-dream-reload-");
    const configPath = path.join(stateDir, "memory-dream-schedule.json");
    const store = new InMemoryMemoryStore();
    await seedEpisodes(store);
    const engine = new DreamingEngine({ store, stateDir });
    const completed: DreamReceipt[] = [];

    const scheduler = new DreamScheduler({
      engine,
      configPath,
      pollIntervalMs: 10_000,
      now: () => new Date(Date.now()).toISOString(),
      initialConfig: { enabled: false, cron: "0 3 * * *", idleAfterMs: 20_000 },
      onDreamCompleted: ({ receipt }) => completed.push(receipt)
    });
    await scheduler.saveConfig();
    scheduler.start();
    try {
      // Disabled initially -> does not fire even past idleAfterMs.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(completed).toHaveLength(0);

      // Simulate `omega memory dream schedule --enable --idle-after 20s` updating disk config externally.
      await writeFile(
        configPath,
        JSON.stringify(
          {
            protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
            enabled: true,
            cron: "0 3 * * *",
            idleAfterMs: 20_000,
            maxCostUsd: 0.25,
            maxTokens: 25_000,
            updatedAt: new Date(Date.now()).toISOString()
          },
          null,
          2
        ),
        "utf8"
      );

      // Next poll tick reloads the schedule and fires the due idle dream!
      await vi.advanceTimersByTimeAsync(10_000);
      await scheduler.waitForInflight();
      expect(completed).toHaveLength(1);
      expect(completed[0]?.status).toBe("applied");
    } finally {
      scheduler.stop();
    }
  });
});

describe("DreamScheduler and a schedule file another process saves at the same moment", () => {
  const on = { enabled: true, cron: "0 3 * * *", idleAfterMs: 1_000, maxCostUsd: 5, maxTokens: 1_000 };
  const later = "2026-12-10T11:00:00.000Z";

  async function makeScheduler() {
    const stateDir = await makeStateDir("omega-dream-shared-");
    const store = new InMemoryMemoryStore();
    await seedEpisodes(store);
    const configPath = path.join(stateDir, "schedule.json");
    const scheduler = new DreamScheduler({
      engine: new DreamingEngine({ store, stateDir }),
      configPath,
      now: () => "2026-12-10T10:00:00.000Z"
    });
    return { scheduler, configPath, turnOff: () => writeFileSync(configPath, JSON.stringify({ ...on, enabled: false, maxCostUsd: 0 })) };
  }

  /** Run `other` once around the first `name` call on `file`, then `run` goes on. */
  async function during(name: "readFile" | "stat", when: "before" | "after", file: string, other: () => void, run: () => Promise<unknown>) {
    const real = fsPromises[name] as (...args: unknown[]) => Promise<unknown>;
    const restore = () => {
      Object.assign(fsPromises, { [name]: real });
      syncBuiltinESMExports();
    };
    let ran = false;
    const hooked = async (...args: unknown[]) => {
      if (args[0] !== file || ran) return real(...args);
      ran = true;
      if (when === "before") other();
      const result = await real(...args);
      if (when === "after") other();
      return result;
    };
    Object.assign(fsPromises, { [name]: hooked });
    syncBuiltinESMExports();
    try {
      await run();
    } finally {
      restore();
    }
    expect(ran).toBe(true);
  }

  it("does not run once it is turned off while the scheduler was reading the file", async () => {
    const { scheduler, configPath, turnOff } = await makeScheduler();
    writeFileSync(configPath, JSON.stringify(on));
    await during("readFile", "after", configPath, turnOff, () => scheduler.loadConfig());

    expect(await scheduler.checkAndRun(later)).toMatchObject({ triggered: false, reason: "disabled" });
    expect(scheduler.getConfig()).toMatchObject({ enabled: false, maxCostUsd: 0 });
  });

  it("does not run once it is turned off right after the scheduler saved the file", async () => {
    const { scheduler, configPath, turnOff } = await makeScheduler();
    await during("stat", "before", configPath, turnOff, () => scheduler.configure(on));

    expect(await scheduler.checkAndRun(later)).toMatchObject({ triggered: false, reason: "disabled" });
    expect(scheduler.getConfig()).toMatchObject({ enabled: false, maxCostUsd: 0 });
  });
});
