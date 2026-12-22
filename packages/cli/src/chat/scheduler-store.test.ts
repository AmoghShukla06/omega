import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileScheduledTaskStore, resolveScheduledTaskStorePath } from "./scheduler-store.js";
import type { ScheduledTask } from "./scheduler.js";

const sample: ScheduledTask = {
  id: "sch_1",
  prompt: "do it",
  trigger: { kind: "once", at: 123 },
  status: "pending",
  createdAt: 1,
  fireCount: 0
};

describe("FileScheduledTaskStore", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "omega-sched-store-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("round-trips tasks through the .omega path", () => {
    const file = resolveScheduledTaskStorePath(dir);
    expect(file).toBe(path.join(dir, ".omega", "scheduled-tasks.json"));
    const store = new FileScheduledTaskStore(file);
    expect(store.load()).toEqual([]); // missing file → empty
    store.save([sample]);
    expect(new FileScheduledTaskStore(file).load()).toEqual([sample]); // fresh instance reads it back
  });

  it("a corrupt file reads as empty (never crashes the session)", () => {
    const file = resolveScheduledTaskStorePath(dir);
    new FileScheduledTaskStore(file).save([sample]); // creates the dir
    writeFileSync(file, "{ not json", "utf8");
    expect(new FileScheduledTaskStore(file).load()).toEqual([]);
  });

  it("a non-array JSON reads as empty", () => {
    const file = path.join(dir, "x.json");
    writeFileSync(file, JSON.stringify({ not: "an array" }), "utf8");
    expect(new FileScheduledTaskStore(file).load()).toEqual([]);
  });

  it("load() leaves out entries that are not usable tasks, and save() keeps them in the file", () => {
    const file = path.join(dir, "mixed.json");
    const unusable = [
      { ...sample, id: "far-once", trigger: { kind: "once", at: 8.64e15 + 1 } },
      { ...sample, id: "far-every", trigger: { kind: "every", intervalMs: 1_000, nextAt: 9e15 } },
      { ...sample, id: "no-interval", trigger: { kind: "every", intervalMs: 0, nextAt: 1 } },
      { ...sample, id: "text-time", trigger: { kind: "once", at: "soon" } },
      { ...sample, id: "no-trigger", trigger: null },
      { ...sample, id: "no-check", trigger: { kind: "monitor" } },
      null,
      "text"
    ];
    writeFileSync(file, JSON.stringify([...unusable, sample]), "utf8");
    const store = new FileScheduledTaskStore(file);
    expect(store.load()).toEqual([sample]);
    store.save([{ ...sample, status: "fired" }]);
    expect(store.load()).toEqual([{ ...sample, status: "fired" }]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([{ ...sample, status: "fired" }, ...unusable]);
  });

  it("save pretty-prints (human-inspectable)", () => {
    const file = path.join(dir, "p.json");
    new FileScheduledTaskStore(file).save([sample]);
    expect(readFileSync(file, "utf8")).toContain("\n  "); // indented
  });
});
