// starting a society must not list or stat other societies' directories (the removal of old run files was
// O(societies) per start, O(N^2) for a burst), and the background removal must never take a file a run here holds.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readdirSync: vi.fn(actual.readdirSync),
    lstatSync: vi.fn(actual.lstatSync),
    writeFileSync: vi.fn(actual.writeFileSync),
  };
});

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  SOCIETY_DURABLE_QUEUE_MAX_AGE_MS,
  openSocietyDurableQueueFile,
  releaseSocietyDurableQueueFile,
  removeSocietyDurableQueueFile,
  resetSocietyDurableQueuePruneForTests,
  societyDurableQueueDirectory,
  waitForSocietyDurableQueuePruneForTests,
} from "./society-durable-queue-file.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-ref2437-prune-"));
  resetSocietyDurableQueuePruneForTests();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A run file of another society, last written `ageMs` ago. */
function otherRunFile(societyId: string, name: string, ageMs: number): string {
  const directory = societyDurableQueueDirectory(root, societyId);
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, name);
  writeFileSync(file, "");
  const at = (Date.now() - ageMs) / 1000;
  utimesSync(file, at, at);
  return file;
}

const OLD = SOCIETY_DURABLE_QUEUE_MAX_AGE_MS + 60_000;

describe("society durable queue file: background removal of old run files", () => {
  it("opening a run reads only its own society directory; old files elsewhere go in the background", async () => {
    const stale = otherRunFile("old-society", "run-000000000000001-00000000.jsonl", OLD);
    const fresh = otherRunFile("live-society", "run-000000000000002-00000000.jsonl", 0);
    const others = [
      path.dirname(stale),
      path.dirname(fresh),
      path.join(root, ".omega", "societies"),
    ];
    vi.mocked(readdirSync).mockClear();
    vi.mocked(lstatSync).mockClear();

    const opened = openSocietyDurableQueueFile({
      societyId: "starting-society",
      resume: false,
      root,
    });
    expect("queueFilePath" in opened).toBe(true);
    const own = societyDurableQueueDirectory(root, "starting-society");
    const touched = [...vi.mocked(readdirSync).mock.calls, ...vi.mocked(lstatSync).mock.calls].map(
      (call) => path.resolve(String(call[0])),
    );
    expect(touched.every((target) => target === own || target.startsWith(own + path.sep))).toBe(
      true,
    );
    expect(touched.some((target) => others.includes(target))).toBe(false);
    // Nothing was removed on the way to the open.
    expect(existsSync(stale)).toBe(true);

    await waitForSocietyDurableQueuePruneForTests(root);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(path.dirname(stale))).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    if ("queueFilePath" in opened) removeSocietyDurableQueueFile(opened.queueFilePath);
  });

  it("never removes a run file this process holds, however old, and removes it once released", async () => {
    const held = openSocietyDurableQueueFile({ societyId: "long-run", resume: false, root });
    if (!("queueFilePath" in held)) throw new Error(held.error);
    const at = (Date.now() - OLD) / 1000;
    utimesSync(held.queueFilePath, at, at);
    await waitForSocietyDurableQueuePruneForTests(root);
    resetSocietyDurableQueuePruneForTests();
    openSocietyDurableQueueFile({ societyId: "next-run", resume: false, root });
    await waitForSocietyDurableQueuePruneForTests(root);
    expect(existsSync(held.queueFilePath)).toBe(true);

    releaseSocietyDurableQueueFile(held.queueFilePath);
    resetSocietyDurableQueuePruneForTests();
    openSocietyDurableQueueFile({ societyId: "third-run", resume: false, root });
    await waitForSocietyDurableQueuePruneForTests(root);
    expect(existsSync(held.queueFilePath)).toBe(false);
  });

  it("schedules one removal pass per root for a burst of starts", async () => {
    for (let index = 0; index < 5; index += 1)
      otherRunFile(`peer-${index}`, "run-000000000000003-00000000.jsonl", 0);
    vi.mocked(readdirSync).mockClear();
    for (let index = 0; index < 50; index += 1)
      openSocietyDurableQueueFile({ societyId: `burst-${index}`, resume: false, root });
    await waitForSocietyDurableQueuePruneForTests(root);
    // Each start lists only its own directory (createRunFile); the background pass uses asynchronous calls.
    expect(vi.mocked(readdirSync).mock.calls.length).toBe(50);
    expect(readdirSync(path.join(root, ".omega", "societies")).length).toBe(55);
  });

  it("makes the society directory again when a removal takes it between mkdir and the create", () => {
    const enoent = Object.assign(new Error("ENOENT: no such file or directory"), {
      code: "ENOENT",
    });
    vi.mocked(writeFileSync).mockImplementationOnce(() => {
      throw enoent;
    });
    const opened = openSocietyDurableQueueFile({ societyId: "raced", resume: false, root });
    expect("queueFilePath" in opened).toBe(true);
    if ("queueFilePath" in opened) expect(existsSync(opened.queueFilePath)).toBe(true);
  });
});
