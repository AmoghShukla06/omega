// FileTraceSink.recordBatch: one lock and one positional write per batch, the same layout, order and recovery as record.
import { mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileTraceSink } from "./file-trace-sink.js";
import { traceEvent } from "./tracing.js";
import type { TraceEvent } from "./types.js";

const ev = (n: number): TraceEvent =>
  traceEvent("trace_batch", "run_batch", "model.stream.delta", { n });
const ns = (events: readonly TraceEvent[]) => events.map((event) => event.data.n);

describe("FileTraceSink.recordBatch", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });
  const tempFile = async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-batch-"));
    dirs.push(dir);
    return path.join(dir, "nested", "trace.json");
  };

  it("creates a valid one-event-per-line array as the first write", async () => {
    const file = await tempFile();
    await new FileTraceSink(file).recordBatch([ev(0), ev(1), ev(2)]);
    const text = await readFile(file, "utf8");
    expect(text.split("\n")).toHaveLength(6);
    expect(ns(JSON.parse(text) as TraceEvent[])).toEqual([0, 1, 2]);
  });

  it("appends in place after record, keeping the layout record writes", async () => {
    const file = await tempFile();
    const sink = new FileTraceSink(file);
    await sink.record(ev(0));
    const before = await stat(file);
    await sink.recordBatch([ev(1), ev(2)]);
    const after = await stat(file);
    expect(after.ino).toBe(before.ino);
    expect(after.size).toBeGreaterThan(before.size);
    await sink.record(ev(3));
    const reference = path.join(path.dirname(file), "reference.json");
    const one = new FileTraceSink(reference);
    for (let n = 0; n < 4; n += 1) await one.record(ev(n));
    const strip = (text: string) => text.replace(/"(id|timestamp)":"[^"]*"/gu, "");
    expect(strip(await readFile(file, "utf8"))).toBe(strip(await readFile(reference, "utf8")));
    expect(ns(await new FileTraceSink(file).list())).toEqual([0, 1, 2, 3]);
  });

  it("rewrites the file whole after an outside truncation or rewrite", async () => {
    const file = await tempFile();
    const sink = new FileTraceSink(file);
    await sink.recordBatch([ev(0), ev(1)]);
    await truncate(file, 0);
    await sink.recordBatch([ev(2)]);
    expect(ns(await new FileTraceSink(file).list())).toEqual([2]);
    await writeFile(file, `[\n${JSON.stringify(ev(9))}\n]\n`);
    await sink.recordBatch([ev(3), ev(4)]);
    expect(ns(await new FileTraceSink(file).list())).toEqual([9, 3, 4]);
  });

  it("keeps call order across record and recordBatch, and across two sinks on one path", async () => {
    const file = await tempFile();
    const a = new FileTraceSink(file);
    const b = new FileTraceSink(file);
    await Promise.all([
      a.record(ev(0)),
      a.recordBatch([ev(1), ev(2)]),
      b.recordBatch([ev(3)]),
      a.record(ev(4)),
      b.recordBatch([ev(5), ev(6)]),
    ]);
    expect(ns(await new FileTraceSink(file).list())).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("recovers the complete lines of a batch append a crash cut short", async () => {
    const file = await tempFile();
    const sink = new FileTraceSink(file);
    await sink.recordBatch([ev(0), ev(1), ev(2), ev(3)]);
    const text = await readFile(file, "utf8");
    // Cut inside the last event line, as a crash during the positional write would.
    await writeFile(file, text.slice(0, text.lastIndexOf("\n]") - 10));
    expect(ns(await new FileTraceSink(file).list())).toEqual([0, 1, 2]);
  });

  it("does nothing for an empty batch", async () => {
    const file = await tempFile();
    await new FileTraceSink(file).recordBatch([]);
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("re-reads the file after a failed batch instead of trusting events that did not land", async () => {
    const file = await tempFile();
    const sink = new FileTraceSink(file);
    await sink.recordBatch([ev(0)]);
    // A file that is not valid JSON makes the next write fail.
    await writeFile(file, "not json");
    await expect(sink.recordBatch([ev(1), ev(2)])).rejects.toThrow();
    await writeFile(file, `[\n${JSON.stringify(ev(7))}\n]\n`);
    expect(ns(await sink.list())).toEqual([7]);
    await sink.recordBatch([ev(8)]);
    expect(ns(await new FileTraceSink(file).list())).toEqual([7, 8]);
  });
});
