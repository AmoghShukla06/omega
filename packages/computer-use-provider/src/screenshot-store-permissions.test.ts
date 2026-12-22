// A screenshot can show a secret on screen: the directory store keeps its folders and files owner-only, whatever the
// process umask, and narrows a screenshot file it replaces. POSIX permission bits only.
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDirectoryScreenshotStore } from "./session-record.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe.skipIf(process.platform === "win32")("directory screenshot store permissions", () => {
  it("creates owner-only folders and screenshot files", async () => {
    const root = await mkdtemp(join(tmpdir(), "omega-shots-"));
    roots.push(root);
    const dir = join(root, "run", "shots");
    const saved = await createDirectoryScreenshotStore(dir).save(1, png);
    expect((await stat(join(root, "run"))).mode & 0o077).toBe(0);
    expect((await stat(dir)).mode & 0o077).toBe(0);
    expect((await stat(saved.path!)).mode & 0o077).toBe(0);
  });

  it("narrows a screenshot file it replaces", async () => {
    const root = await mkdtemp(join(tmpdir(), "omega-shots-"));
    roots.push(root);
    await writeFile(join(root, "0002.png"), "old", { mode: 0o644 });
    const saved = await createDirectoryScreenshotStore(root).save(2, png);
    expect((await stat(saved.path!)).mode & 0o077).toBe(0);
  });
});
