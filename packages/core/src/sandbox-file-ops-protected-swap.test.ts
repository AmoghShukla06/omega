/**
 * LocalSandbox file operations check a protected path (forbidden or read-only) on what they act on.
 * Each case lets the checks pass on a plain path, then swaps it for a link to a protected path inside
 * the root before the operation acts: the operation must refuse and the protected file stays as it was.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";

let base = "";
let root = "";

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "omega-protected-swap-")));
  root = path.join(base, "root");
  await mkdir(path.join(root, "vault"), { recursive: true });
  await writeFile(path.join(root, "vault", "f"), "PROTECTED");
  await writeFile(path.join(root, "locked"), "LOCKED");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

/** After the `count`-th passing root check for `requested`, `swapped` becomes a link to `target` (both under the root). */
function swappingSandbox(
  requested: string,
  count: number,
  swapped: string,
  target: string,
): LocalSandbox {
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    antiLeak: { forbiddenPaths: ["vault"], readOnlyPaths: ["locked"] },
  });
  const internals = sandbox as unknown as Record<string, (...args: unknown[]) => Promise<void>>;
  const check = internals["assertCanonicalPathInsideAllowedRoot"]!.bind(sandbox);
  let seen = 0;
  internals["assertCanonicalPathInsideAllowedRoot"] = async (...args: unknown[]) => {
    await check(...args);
    if (args[0] === requested && ++seen === count) {
      await rm(path.join(root, swapped), { recursive: true, force: true });
      await symlink(path.join(root, target), path.join(root, swapped));
    }
  };
  return sandbox;
}

describe("a path swapped for a link to a protected path after its check is refused", () => {
  it("readFile and readFileBytes do not read a forbidden file", async () => {
    await writeFile(path.join(root, "f"), "plain");
    await expect(swappingSandbox("f", 1, "f", "vault/f").readFile("f")).rejects.toThrow();
    await rm(path.join(root, "f"));
    await writeFile(path.join(root, "f"), "plain");
    await expect(swappingSandbox("f", 1, "f", "vault/f").readFileBytes("f", 64)).rejects.toThrow();
  });

  it("copyFile does not copy a forbidden file out", async () => {
    await writeFile(path.join(root, "src"), "plain");
    await expect(
      swappingSandbox("src", 1, "src", "vault/f").copyFile("src", "loot"),
    ).rejects.toThrow();
    expect(existsSync(path.join(root, "loot"))).toBe(false);
  });

  it("writeFile does not replace a read-only file", async () => {
    await writeFile(path.join(root, "f"), "plain");
    await expect(swappingSandbox("f", 1, "f", "locked").writeFile("f", "NEW")).rejects.toThrow();
    expect(await readFile(path.join(root, "locked"), "utf8")).toBe("LOCKED");
  });

  it("deleteFile and moveFile do not reach a forbidden folder through a swapped parent", async () => {
    await mkdir(path.join(root, "sub"));
    await writeFile(path.join(root, "sub", "f"), "plain");
    await expect(swappingSandbox("sub/f", 1, "sub", "vault").deleteFile("sub/f")).rejects.toThrow();
    expect(await readFile(path.join(root, "vault", "f"), "utf8")).toBe("PROTECTED");
    await rm(path.join(root, "sub"));
    await mkdir(path.join(root, "sub"));
    await writeFile(path.join(root, "sub", "f"), "plain");
    await expect(
      swappingSandbox("sub/f", 1, "sub", "vault").moveFile("sub/f", "loot"),
    ).rejects.toThrow();
    expect(await readFile(path.join(root, "vault", "f"), "utf8")).toBe("PROTECTED");
    expect(existsSync(path.join(root, "loot"))).toBe(false);
  });

  it("writeFile creates no folder inside a forbidden folder through a swapped parent", async () => {
    await mkdir(path.join(root, "sub"));
    await expect(
      swappingSandbox("sub/new/f", 1, "sub", "vault").writeFile("sub/new/f", "NEW"),
    ).rejects.toThrow();
    expect(existsSync(path.join(root, "vault", "new"))).toBe(false);
  });
});
