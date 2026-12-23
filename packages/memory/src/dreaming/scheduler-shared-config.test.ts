import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { DreamingEngine } from "./engine.js";
import { DreamScheduler } from "./scheduler.js";
import type { DreamScheduleConfig } from "./types.js";

/** What another process does right after this one has read, or has published, the schedule file. Each runs once. */
const other = vi.hoisted(
  (): {
    file: string;
    afterRead?: () => void;
    afterPublish?: () => void;
    refuseWrites?: boolean;
  } => ({ file: "" }),
);
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { storePathOf } = await import("../held-directory.test-support.js");
  const read = (file: unknown): void => {
    if (storePathOf(file) !== other.file) return;
    const then = other.afterRead;
    delete other.afterRead;
    then?.();
  };
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const content = await actual.readFile(...args);
      read(args[0]);
      return content;
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (storePathOf(args[0]) !== other.file) return handle;
      const readFile = handle.readFile.bind(handle);
      return Object.assign(handle, {
        readFile: async () => {
          const content = await readFile();
          read(args[0]);
          return content;
        },
      });
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      const target = storePathOf(args[1]);
      if (target === other.file && other.refuseWrites === true) {
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      await actual.rename(...args);
      if (target !== other.file) return;
      const then = other.afterPublish;
      delete other.afterPublish;
      then?.();
    },
  };
});

const NOW = "2026-12-10T10:00:00.000Z";
const LATER = "2026-12-10T12:00:00.000Z";

describe("a dream schedule that two processes share", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-dream-shared-"));
    other.file = path.join(dir, "schedule.json");
  });
  afterEach(async () => {
    delete other.afterRead;
    delete other.afterPublish;
    delete other.refuseWrites;
    await rm(dir, { recursive: true, force: true });
  });

  const scheduler = (initialConfig: { enabled: boolean } = { enabled: false }) =>
    new DreamScheduler({
      engine: new DreamingEngine({ store: new InMemoryMemoryStore(), stateDir: dir }),
      configPath: other.file,
      now: () => NOW,
      initialConfig,
    });
  const onDisk = () => JSON.parse(readFileSync(other.file, "utf8")) as DreamScheduleConfig;
  /** Turns dreaming off the way another process does: a new file renamed into place. */
  const turnOff = () => {
    writeFileSync(`${other.file}.other`, JSON.stringify({ ...onDisk(), enabled: false }, null, 2));
    renameSync(`${other.file}.other`, other.file);
  };

  it("runs once it is idle long enough: the check the next tests rely on", async () => {
    const mine = scheduler();
    await mine.configure({ enabled: true, idleAfterMs: 1_000 });
    expect(await mine.checkAndRun(LATER)).toMatchObject({ triggered: true, reason: "idle" });
  });

  it("stops when dreaming is turned off right after it read the schedule", async () => {
    await scheduler().configure({ enabled: true, idleAfterMs: 1_000 });
    const mine = scheduler();
    other.afterRead = turnOff;
    expect((await mine.loadConfig()).enabled).toBe(true);
    expect(other.afterRead).toBeUndefined();
    expect(await mine.checkAndRun(LATER)).toEqual({ triggered: false, reason: "disabled" });
  });

  it("stops when dreaming is turned off right after it saved the schedule", async () => {
    const mine = scheduler();
    other.afterPublish = turnOff;
    await mine.configure({ enabled: true, idleAfterMs: 1_000 });
    expect(other.afterPublish).toBeUndefined();
    expect(await mine.checkAndRun(LATER)).toEqual({ triggered: false, reason: "disabled" });
  });

  it("changes only the fields it was given: what another process set since stays, and off stays off", async () => {
    const mine = scheduler();
    await mine.configure({ enabled: true, idleAfterMs: 1_000 });
    await scheduler().configure({ enabled: false, maxTokens: 7 });
    expect(await mine.configure({ maxCostUsd: 0.125 })).toMatchObject({
      enabled: false,
      idleAfterMs: 1_000,
      maxCostUsd: 0.125,
      maxTokens: 7,
    });
    expect(onDisk()).toMatchObject({
      enabled: false,
      idleAfterMs: 1_000,
      maxCostUsd: 0.125,
      maxTokens: 7,
    });
    expect(await mine.checkAndRun(LATER)).toEqual({ triggered: false, reason: "disabled" });
    expect((await mine.configure({ enabled: true })).enabled).toBe(true);
  });

  it("does not turn dreaming on again by saving an older copy, and still writes a first file as it is", async () => {
    const mine = scheduler({ enabled: true });
    await mine.saveConfig();
    expect(onDisk().enabled).toBe(true);
    await scheduler().configure({ enabled: false });
    await mine.saveConfig();
    expect(onDisk().enabled).toBe(false);
    expect(mine.getConfig().enabled).toBe(false);
  });

  it("stops at once when it is turned off, also when the file cannot be written", async () => {
    await scheduler().configure({ enabled: true, idleAfterMs: 1_000 });
    for (const readFirst of [true, false]) {
      const mine = scheduler({ enabled: true });
      if (readFirst) await mine.loadConfig();
      other.refuseWrites = true;
      const off = mine.configure({ enabled: false });
      expect(mine.getConfig().enabled).toBe(false);
      await expect(off).rejects.toThrow("no space left on device");
      expect(onDisk().enabled).toBe(true);
      expect(await mine.checkAndRun(LATER)).toEqual({ triggered: false, reason: "disabled" });
      other.refuseWrites = false;

      // A change made elsewhere to a file that still says "on" does not start it either, and its next save writes "off".
      await scheduler().configure({ maxTokens: readFirst ? 21 : 22 });
      expect(onDisk().enabled).toBe(true);
      expect(await mine.checkAndRun(LATER)).toEqual({ triggered: false, reason: "disabled" });
      expect((await mine.configure({ maxCostUsd: 0.25 })).enabled).toBe(false);
      expect(onDisk().enabled).toBe(false);

      // Turned on again on purpose, by another process, it runs.
      await scheduler().configure({ enabled: true });
      expect(await mine.checkAndRun(LATER)).toMatchObject({ triggered: true, reason: "idle" });
    }
  });

  it("runs again when it is turned on here after an off that could not be saved", async () => {
    const mine = scheduler();
    await mine.configure({ enabled: true, idleAfterMs: 1_000 });
    other.refuseWrites = true;
    await expect(mine.configure({ enabled: false })).rejects.toThrow();
    await expect(mine.configure({ enabled: true })).rejects.toThrow();
    expect(await mine.checkAndRun(LATER)).toEqual({ triggered: false, reason: "disabled" });
    other.refuseWrites = false;
    expect((await mine.configure({ enabled: true })).enabled).toBe(true);
    expect(await mine.checkAndRun(LATER)).toMatchObject({ triggered: true, reason: "idle" });
  });

  it("obeys an off switch in a file whose cron is not valid", async () => {
    const mine = scheduler();
    await mine.configure({ enabled: true, idleAfterMs: 1_000 });
    writeFileSync(other.file, JSON.stringify({ ...onDisk(), enabled: false, cron: "nonsense" }));
    expect(await mine.checkAndRun(LATER)).toEqual({ triggered: false, reason: "disabled" });
    await expect(mine.loadConfig()).rejects.toThrow();
  });

  it("applies every change when several schedulers configure one file at once", async () => {
    await Promise.all([
      scheduler().configure({ enabled: false }),
      scheduler().configure({ maxCostUsd: 0.5 }),
      scheduler().configure({ maxTokens: 9 }),
      scheduler().configure({ cron: "5 4 * * *" }),
    ]);
    expect(onDisk()).toMatchObject({
      enabled: false,
      maxCostUsd: 0.5,
      maxTokens: 9,
      cron: "5 4 * * *",
    });
    expect(existsSync(`${other.file}.lock`)).toBe(false);
  });

  it("keeps an off switch from a file whose cron is not valid, and refuses a bad patch without touching the file", async () => {
    writeFileSync(other.file, JSON.stringify({ enabled: false, cron: "nonsense", maxTokens: 11 }));
    const mine = scheduler({ enabled: true });
    await expect(mine.configure({ maxTokens: -1 })).rejects.toThrow(
      "maxTokens must be a non-negative finite number.",
    );
    await expect(mine.configure({ cron: "nonsense" })).rejects.toThrow();
    expect(onDisk().cron).toBe("nonsense");
    expect(await mine.configure({ maxCostUsd: 0.5 })).toMatchObject({
      enabled: false,
      maxTokens: 11,
      maxCostUsd: 0.5,
      cron: "0 3 * * *",
    });
  });
});
