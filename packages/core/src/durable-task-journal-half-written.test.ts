import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FileOmegaDurableTaskJournalStore,
  createOmegaDurableTaskJournalRecord,
  type OmegaDurableTaskJournalRecord,
  type OmegaDurableTaskJournalStatus,
} from "./index.js";

/** One finished step, as the journal line `save` writes for it. */
function step(
  key: string,
  status: OmegaDurableTaskJournalStatus = "succeeded",
  result = `result of ${key}`,
): OmegaDurableTaskJournalRecord {
  return createOmegaDurableTaskJournalRecord({
    taskId: "task",
    epochId: "e1",
    stepId: key,
    idempotencyKey: key,
    stepKind: "activity",
    status,
    ...(status === "succeeded" ? { result } : {}),
    createdAt: "2026-06-09T00:00:00.000Z",
    updatedAt: "2026-06-09T00:00:00.000Z",
  });
}
const lineOf = (record: OmegaDurableTaskJournalRecord): string => `${JSON.stringify(record)}\n`;

/**
 * Another process saving one step the way `save` does: it takes `<journal>.lock`, appends the line and lets go of the lock. It
 * stops after the first part of the line, says `half`, and finishes the line when it is told to.
 */
const WRITER = `
const fs = require("node:fs");
const [file, line, cut] = [process.argv[1], process.argv[2], Number(process.argv[3])];
const bytes = Buffer.from(line, "utf8");
const lock = file + ".lock";
fs.mkdirSync(lock);
fs.writeFileSync(lock + "/owner.json", JSON.stringify({ pid: process.pid, token: "writer", createdAt: new Date().toISOString() }));
const out = fs.openSync(file, "a");
fs.writeSync(out, bytes, 0, cut);
process.stdout.write("half\\n");
process.stdin.once("data", () => {
  fs.writeSync(out, bytes, cut, bytes.length - cut);
  fs.closeSync(out);
  fs.rmSync(lock, { recursive: true });
  process.stdout.write("saved\\n");
  process.stdin.destroy();
});
`;

class SlowWriter {
  private seen = "";
  private constructor(private readonly child: ChildProcess) {
    child.stdout!.on("data", (chunk: Buffer) => {
      this.seen += chunk.toString("utf8");
    });
  }
  static async start(
    file: string,
    record: OmegaDurableTaskJournalRecord,
    cut: number,
  ): Promise<SlowWriter> {
    const writer = new SlowWriter(
      spawn(process.execPath, ["-e", WRITER, file, lineOf(record), String(cut)], {
        stdio: ["pipe", "pipe", "inherit"],
      }),
    );
    await writer.says("half");
    return writer;
  }
  async finish(): Promise<void> {
    this.child.stdin!.write("go\n");
    await this.says("saved");
  }
  kill(): void {
    this.child.kill("SIGKILL");
  }
  async exited(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null)
      await new Promise((resolve) => this.child.once("exit", resolve));
  }
  private says(word: string): Promise<void> {
    if (this.seen.includes(word)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.child.stdout!.on("data", () => {
        if (this.seen.includes(word)) resolve();
      });
      this.child.once("exit", (code) => {
        reject(new Error(`the writer stopped (${String(code)}) before it said ${word}`));
      });
    });
  }
}

describe("a durable-task journal read while another process is saving a step", () => {
  let dir: string;
  let file: string;
  let writer: SlowWriter | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-journal-half-"));
    file = path.join(dir, "journal.jsonl");
  });
  afterEach(async () => {
    writer?.kill();
    writer = undefined;
    await rm(dir, { recursive: true, force: true });
  });
  const keysOnDisk = async (): Promise<string[]> =>
    (await new FileOmegaDurableTaskJournalStore(file).list())
      .map((record) => record.idempotencyKey)
      .sort();

  for (const [how, before] of [
    ["opened on", false],
    ["already open before", true],
  ] as const) {
    for (const [part, share] of [
      ["the first byte", 0],
      ["half", 0.5],
      ["all but the newline", 1],
    ] as const) {
      it(`keeps the other process's step when the store was ${how} ${part} of its line`, async () => {
        await writeFile(file, lineOf(step("first")), "utf8");
        const store = new FileOmegaDurableTaskJournalStore(file);
        if (before) expect(await store.list()).toHaveLength(1);
        const other = step("other");
        writer = await SlowWriter.start(
          file,
          other,
          Math.max(1, Math.floor((lineOf(other).length - 1) * share)),
        );

        expect((await store.get("first"))?.status).toBe("succeeded");
        await writer.finish();
        expect((await store.get("other"))?.result).toBe("result of other");
        await store.save(step("mine"));
        expect(await keysOnDisk()).toEqual(["first", "mine", "other"]);
      });
    }
  }

  it("keeps the other process's step when it is the first line of the journal", async () => {
    const other = step("other");
    writer = await SlowWriter.start(file, other, 40);
    const store = new FileOmegaDurableTaskJournalStore(file);
    expect(await store.list()).toEqual([]);
    await writer.finish();
    await store.save(step("mine"));
    expect(await keysOnDisk()).toEqual(["mine", "other"]);
    expect((await store.get("other"))?.status).toBe("succeeded");
  });

  it("keeps it when the save that follows rewrites the file, and when a prune does", async () => {
    await writeFile(file, lineOf(step("old", "started")) + lineOf(step("old")), "utf8");
    const store = new FileOmegaDurableTaskJournalStore(file, { autoCompactDeadLines: 1 });
    const other = step("other", "succeeded", "é".repeat(2_000));
    writer = await SlowWriter.start(file, other, 1_001);
    expect(await store.list()).toHaveLength(1);
    await writer.finish();
    await store.save(step("mine", "started"));
    await store.save(step("mine")); // supersedes a line, so this save rewrites the file
    expect((await readFile(file, "utf8")).trim().split("\n")).toHaveLength(3);
    expect(await store.prune({ taskId: "none" })).toBe(0);
    expect(await store.prune({ olderThanIso: "2020-01-01T00:00:00.000Z" })).toBe(0);
    expect(await keysOnDisk()).toEqual(["mine", "old", "other"]);
    expect((await store.get("other"))?.result).toBe("é".repeat(2_000));
  });

  it("still drops the half line of a process that stopped, once it holds the lock itself", async () => {
    await writeFile(file, lineOf(step("first")), "utf8");
    const store = new FileOmegaDurableTaskJournalStore(file);
    writer = await SlowWriter.start(file, step("lost"), 60);
    expect(await store.list()).toHaveLength(1);
    writer.kill();
    await writer.exited();
    await store.save(step("mine"));
    expect(await keysOnDisk()).toEqual(["first", "mine"]);
    const text = await readFile(file, "utf8");
    expect(text.endsWith("\n")).toBe(true);
    expect(text).not.toContain("lost");
  });

  it("never rewrites the file from an index that missed something: the rewrite reads the file again first", async () => {
    // The same inode number and a larger size, with other content before it: what a store sees when the journal was rewritten twice
    // and the file system gave the second file the number of the first.
    await writeFile(file, lineOf(step("a", "succeeded", "x".repeat(400))), "utf8");
    const store = new FileOmegaDurableTaskJournalStore(file, { autoCompactDeadLines: 1 });
    expect(await store.list()).toHaveLength(1);
    const handle = await open(file, "r+");
    await handle.truncate(0);
    await handle.write(lineOf(step("b")) + lineOf(step("c")) + lineOf(step("d")), 0, "utf8");
    await handle.close();
    await store.save(step("mine", "started"));
    await store.save(step("mine"));
    expect(await keysOnDisk()).toEqual(["b", "c", "d", "mine"]);
  });

  it("reads one file when another process rewrites the journal and adds to it", async () => {
    await writeFile(file, lineOf(step("a")) + lineOf(step("b")), "utf8");
    const store = new FileOmegaDurableTaskJournalStore(file);
    expect(await store.list()).toHaveLength(2);
    await writeFile(
      `${file}.next`,
      lineOf(step("b")) + lineOf(step("c", "succeeded", "y".repeat(900))),
      "utf8",
    );
    await rename(`${file}.next`, file);
    await appendFile(file, lineOf(step("d")), "utf8");
    expect((await store.list()).map((record) => record.idempotencyKey).sort()).toEqual([
      "b",
      "c",
      "d",
    ]);
  });
});
