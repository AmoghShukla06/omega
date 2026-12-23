/**
 * Opening a file-backed work queue reads the log and notes how far it read, while other processes keep appending. An event that lands in between must
 * reach the opened queue: one it silently skipped would let it queue the same key a second time. These tests put another writer's append exactly
 * before or after that read, through a mock of `node:fs` that only this file installs.
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkQueue } from "./harness-os/process-queue/queue.js";

const seam = vi.hoisted(() => ({
  file: "",
  before: undefined as (() => void) | undefined,
  after: undefined as (() => void) | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const once = (when: "before" | "after"): void => {
    const run = seam[when];
    seam[when] = undefined;
    run?.();
  };
  const read = ((file: string, ...rest: never[]) => {
    if (file !== seam.file) return real.readFileSync(file, ...rest);
    once("before");
    const text = real.readFileSync(file, ...rest);
    once("after");
    return text;
  }) as typeof real.readFileSync;
  return { ...real, readFileSync: read, default: { ...real, readFileSync: read } };
});

let root = "";
let file = "";
const job = (key: string) => ({ idempotencyKey: key, kind: "job", payload: {} });
const keysInLog = (): string[] =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => (JSON.parse(line) as { item: { idempotencyKey: string } }).item.idempotencyKey);

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-queue-open-"));
  file = path.join(root, "queue.jsonl");
});
afterEach(() => {
  seam.file = "";
  seam.before = undefined;
  seam.after = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("a file-backed work queue opened while another process appends", () => {
  for (const when of ["before", "after"] as const) {
    it(`an event appended just ${when} the read is seen once, and its key is not queued twice`, () => {
      const other = createWorkQueue({ filePath: file });
      other.enqueue(job("first"));
      seam.file = file;
      seam[when] = () => void other.enqueue(job("shared"));
      const opened = createWorkQueue({ filePath: file });
      expect(seam[when], "the append ran inside the open").toBeUndefined();
      const again = opened.enqueue(job("shared"));
      expect(again.deduped).toBe(true);
      expect(opened.list().map((item) => item.idempotencyKey)).toEqual(["first", "shared"]);
      opened.enqueue(job("third"));
      expect(keysInLog()).toEqual(["first", "shared", "third"]);
      expect(opened.listEvents().map((event) => event.seq)).toEqual([0, 1, 2]);
    });
  }

  it("an item another worker leased during the read is not leased a second time", () => {
    const other = createWorkQueue({ filePath: file });
    other.enqueue(job("first"));
    seam.file = file;
    seam.after = () => void other.lease("worker-1");
    const opened = createWorkQueue({ filePath: file });
    expect(opened.lease("worker-2")).toBeUndefined();
    expect(opened.list({ state: "leased" }).map((item) => item.idempotencyKey)).toEqual(["first"]);
    expect(opened.listEvents().map((event) => event.type)).toEqual(["enqueued", "leased"]);
  });

  for (const [when, what] of [
    ["before", "when the open began"],
    ["after", "during the read"],
  ] as const) {
    it(`an event half written ${what} is seen once it is complete, and its key is not queued twice`, () => {
      const other = createWorkQueue({ filePath: file });
      other.enqueue(job("first"));
      const start = readFileSync(file).length;
      other.enqueue(job("shared"));
      const line = readFileSync(file).subarray(start);
      const half = Math.floor(line.length / 2);
      truncateSync(file, start + half);
      seam.file = file;
      seam[when] = () => appendFileSync(file, line.subarray(half));
      const opened = createWorkQueue({ filePath: file });
      expect(seam[when], "the line was completed inside the open").toBeUndefined();
      expect(opened.enqueue(job("shared")).deduped).toBe(true);
      expect(opened.enqueue(job("third")).deduped).toBe(false);
      expect(keysInLog()).toEqual(["first", "shared", "third"]);
      expect(opened.listEvents().map((event) => event.seq)).toEqual([0, 1, 2]);
    });
  }
});
