/**
 * The append helper and the event log hold a bounded number of directories open, also when the open of the file itself fails: past the bound a pinned
 * directory is opened again for the call, and a call that fails closes it.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "./contracts.js";
import { createMemoryEventLog } from "./event-log/index.js";
import { appendStoreFileSync } from "./store-file-write.js";
const HELD_AT_MOST = 64;
/** Counts through /proc, and makes an open fail by file mode, which root passes. */
const countable = process.platform === "linux" && process.getuid?.() !== 0;
let top = "";
let directories: string[] = [];
beforeEach(() => {
  top = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-open-bound-")));
  directories = Array.from({ length: 100 }, (_, n) => path.join(top, `d-${n}`));
  for (const directory of directories) mkdirSync(directory);
});
afterEach(() => {
  for (const directory of directories) chmodSync(directory, 0o700);
  rmSync(top, { recursive: true, force: true });
});
const open = (): number =>
  readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`).startsWith(top);
    } catch {
      return false;
    }
  }).length;
describe.skipIf(!countable)("directories held open after a failed open", () => {
  it("appends to files that cannot be written", () => {
    const files = directories.map((directory) => path.join(directory, "a.log"));
    for (const file of files) appendStoreFileSync(file, "one\n");
    expect(open()).toBeLessThanOrEqual(HELD_AT_MOST);
    for (const file of files) chmodSync(file, 0o400);
    for (const file of files) expect(() => appendStoreFileSync(file, "two\n")).toThrow(/EACCES/);
    expect(open()).toBeLessThanOrEqual(HELD_AT_MOST);
  });
  it("event logs that cannot create their file", () => {
    const logs = directories.map((directory) =>
      createMemoryEventLog({ filePath: path.join(directory, "events.jsonl") }),
    );
    for (const directory of directories) chmodSync(directory, 0o500);
    const scope = createMemoryScopeRef({ id: "a", scope: "agent", orgId: "acme", agentId: "a" });
    const producer = { id: "w", source: "learning" as const };
    const event = { kind: "claim" as const, scope, producer, content: { text: "one" } };
    for (const log of logs)
      expect(() => log.append(event)).toThrow(
        expect.objectContaining({ code: "MEV_INVALID_PERSISTENCE" }) as never,
      );
    expect(open()).toBeLessThanOrEqual(HELD_AT_MOST);
  });
});
