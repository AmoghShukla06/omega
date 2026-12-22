/**
 * The trace file is rewritten through a private temp file with an unguessable name, created
 * exclusively: a link planted at the old predictable name is never followed, and the trace stays
 * readable by its owner only.
 */
import { lstatSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileTraceSink } from "./file-trace-sink.js";
import type { TraceEvent } from "./types.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-trace-temp-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const event = (id: string): TraceEvent =>
  ({
    id,
    traceId: "t",
    runId: "r",
    kind: "run.started",
    timestamp: "2026-12-01T00:00:00.000Z",
    data: { n: 1 },
  }) as TraceEvent;

describe("FileTraceSink temp file", () => {
  it("never writes through a link at the predictable temp name and keeps the trace private", async () => {
    const file = path.join(dir, "trace.json");
    const victim = path.join(dir, "victim.txt");
    await writeFile(victim, "keep me\n");
    await symlink(victim, `${file}.${process.pid}.tmp`);
    const sink = new FileTraceSink(file);
    await sink.record(event("e1"));
    await sink.record(event("e2"));
    expect(await readFile(victim, "utf8")).toBe("keep me\n");
    expect(lstatSync(file).isFile()).toBe(true);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await sink.list("t")).map((item) => item.id)).toEqual(["e1", "e2"]);
  });

  it("refuses a trace path that is a link", async () => {
    const file = path.join(dir, "trace.json");
    const victim = path.join(dir, "victim.json");
    await writeFile(victim, "[]\n");
    await symlink(victim, file);
    await expect(new FileTraceSink(file).record(event("e1"))).rejects.toThrow();
    expect(await readFile(victim, "utf8")).toBe("[]\n");
  });
});
