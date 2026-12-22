/**
 * The brain file is replaced through a private temp file, never written or chmodded through a link, and
 * a `--solo` brain whose folder is a link out of the workspace is not opened at all.
 */
import { lstatSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileBrain, openSocietyBrain } from "./brain-store.js";

let base: string;
let victim: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "omega-brain-links-"));
  victim = path.join(base, "victim.txt");
  await writeFile(victim, "keep me\n", { mode: 0o644 });
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const note = {
  goal: "note the build flag",
  artifact: "n/a",
  executionVerified: false,
  insight: "the build uses the fast flag",
  provenance: { source: "society-chat" as const },
};

describe("brain store links", () => {
  it("replaces a link planted at the brain file instead of writing through it", async () => {
    const dir = path.join(base, "brain");
    await mkdir(dir);
    await symlink(victim, path.join(dir, "insights-brain.json"));
    expect((await createFileBrain(dir, false).contribute(note)).written).toBe(true);
    expect(await readFile(victim, "utf8")).toBe("keep me\n");
    expect((await stat(victim)).mode & 0o777).toBe(0o644);
    expect(lstatSync(path.join(dir, "insights-brain.json")).isFile()).toBe(true);
    expect((await stat(path.join(dir, "insights-brain.json"))).mode & 0o777).toBe(0o600);
  });

  it("does not open a --solo brain whose folder is a link out of the workspace", async () => {
    const workspace = path.join(base, "ws");
    const elsewhere = path.join(base, "elsewhere");
    await mkdir(path.join(workspace, ".omega"), { recursive: true });
    await mkdir(elsewhere);
    await symlink(elsewhere, path.join(workspace, ".omega", "brain-solo"));
    const write = await openSocietyBrain(["--solo"], { workspaceRoot: workspace }).contribute(note);
    expect(write.written).toBe(false);
    await expect(stat(path.join(elsewhere, "insights-brain.json"))).rejects.toThrow();
  });
});
