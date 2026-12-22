/**
 * Seeding a container workspace writes only under its root: a link planted in the workspace (a folder
 * or the file itself) is refused, never written through.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SandboxWorkspace } from "../sandbox/types.js";
import { seedHostWorkspace } from "./workspace-fs.js";

let base = "";
let workspace: SandboxWorkspace;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "omega-seed-links-")));
  await mkdir(path.join(base, "ws"));
  await mkdir(path.join(base, "outside"));
  await writeFile(path.join(base, "outside", "victim"), "OUTSIDE");
  workspace = {
    id: "csbx_seed",
    rootDir: path.join(base, "ws"),
    providerId: "test",
    createdAt: new Date(0).toISOString(),
  } as SandboxWorkspace;
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("seedHostWorkspace and links planted in the workspace", () => {
  it("refuses a folder link and a file link out of the workspace", async () => {
    await symlink(path.join(base, "outside"), path.join(base, "ws", "out"));
    await expect(seedHostWorkspace(workspace, { "out/x": "PWNED" })).rejects.toThrow();
    await expect(seedHostWorkspace(workspace, { "out/new/x": "PWNED" })).rejects.toThrow();
    expect(existsSync(path.join(base, "outside", "x"))).toBe(false);
    expect(existsSync(path.join(base, "outside", "new"))).toBe(false);
    await symlink(path.join(base, "outside", "victim"), path.join(base, "ws", "y"));
    await expect(seedHostWorkspace(workspace, { y: "PWNED" })).rejects.toThrow();
    expect(await readFile(path.join(base, "outside", "victim"), "utf8")).toBe("OUTSIDE");
  });

  it("still seeds nested files", async () => {
    await seedHostWorkspace(workspace, { "a/b/c.txt": "c", "top.txt": new Uint8Array([104, 105]) });
    expect(await readFile(path.join(base, "ws", "a", "b", "c.txt"), "utf8")).toBe("c");
    expect(await readFile(path.join(base, "ws", "top.txt"), "utf8")).toBe("hi");
  });
});
