/**
 * LocalSandbox file operations act on what they checked. Each case lets the path checks pass on a
 * plain file or directory, then swaps that path for a link out of the root before the operation acts:
 * the operation must refuse and nothing outside the root may be read, written, moved or removed.
 */
import { constants, existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";

let base = "";
let root = "";
let outside = "";

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "omega-file-swap-")));
  root = path.join(base, "root");
  outside = path.join(base, "outside");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(path.join(outside, "secret"), "OUTSIDE");
  await writeFile(path.join(outside, "f"), "OUTSIDE");
  await mkdir(path.join(outside, "d"));
  await writeFile(path.join(outside, "d", "keep"), "OUTSIDE");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

/**
 * A sandbox whose `count`-th passing path check for `requested` is followed by replacing `swapped`
 * (relative to the root) with a symlink to `target`: the moment between the check and the act.
 */
function swappingSandbox(
  requested: string,
  count: number,
  swapped: string,
  target: string,
): LocalSandbox {
  const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });
  const internals = sandbox as unknown as Record<string, (...args: unknown[]) => Promise<void>>;
  const check = internals["assertCanonicalPathInsideAllowedRoot"]!.bind(sandbox);
  let seen = 0;
  internals["assertCanonicalPathInsideAllowedRoot"] = async (...args: unknown[]) => {
    await check(...args);
    if (args[0] === requested && ++seen === count) {
      await rm(path.join(root, swapped), { recursive: true, force: true });
      await symlink(target, path.join(root, swapped));
    }
  };
  return sandbox;
}

describe("a path swapped for a link after its check is refused", () => {
  it("readFile and readFileBytes do not read through a swapped last component", async () => {
    await writeFile(path.join(root, "f"), "inside");
    await expect(
      swappingSandbox("f", 1, "f", path.join(outside, "secret")).readFile("f"),
    ).rejects.toThrow();
    await rm(path.join(root, "f"));
    await writeFile(path.join(root, "f"), "inside");
    await expect(
      swappingSandbox("f", 1, "f", path.join(outside, "secret")).readFileBytes("f", 64),
    ).rejects.toThrow();
  });

  it("writeFile does not write through a swapped last component, nor a dangling link", async () => {
    await writeFile(path.join(root, "f"), "inside");
    await expect(
      swappingSandbox("f", 1, "f", path.join(outside, "f")).writeFile("f", "NEW"),
    ).rejects.toThrow();
    expect(await readFile(path.join(outside, "f"), "utf8")).toBe("OUTSIDE");
    await rm(path.join(root, "f"));
    await writeFile(path.join(root, "f"), "inside");
    await expect(
      swappingSandbox("f", 1, "f", path.join(outside, "new")).writeFile("f", "NEW"),
    ).rejects.toThrow();
    expect(existsSync(path.join(outside, "new"))).toBe(false);
  });

  it("writeFile does not create its file under a swapped parent directory", async () => {
    await mkdir(path.join(root, "sub"));
    await expect(
      swappingSandbox("sub/f", 2, "sub", outside).writeFile("sub/f", "NEW"),
    ).rejects.toThrow();
    expect(await readFile(path.join(outside, "f"), "utf8")).toBe("OUTSIDE");
  });

  it("copyFile neither reads a swapped source nor writes a swapped destination", async () => {
    await writeFile(path.join(root, "src"), "inside");
    await expect(
      swappingSandbox("src", 1, "src", path.join(outside, "secret")).copyFile("src", "loot"),
    ).rejects.toThrow();
    expect(existsSync(path.join(root, "loot"))).toBe(false);
    await writeFile(path.join(root, "payload"), "payload");
    await writeFile(path.join(root, "dst"), "old");
    await expect(
      swappingSandbox("dst", 2, "dst", path.join(outside, "f")).copyFile("payload", "dst", {
        overwrite: true,
      }),
    ).rejects.toThrow();
    expect(await readFile(path.join(outside, "f"), "utf8")).toBe("OUTSIDE");
  });

  it("writeFile and copyFile create no folder under a swapped parent directory", async () => {
    await mkdir(path.join(root, "sub"));
    await expect(
      swappingSandbox("sub/new/f", 1, "sub", outside).writeFile("sub/new/f", "NEW"),
    ).rejects.toThrow();
    expect(existsSync(path.join(outside, "new"))).toBe(false);
    await rm(path.join(root, "sub"));
    await mkdir(path.join(root, "sub"));
    await writeFile(path.join(root, "payload"), "payload");
    await expect(
      swappingSandbox("sub/new/f", 1, "sub", outside).copyFile("payload", "sub/new/f"),
    ).rejects.toThrow();
    expect(existsSync(path.join(outside, "new"))).toBe(false);
  });

  it("moveFile does not move a file out of a swapped parent directory", async () => {
    await mkdir(path.join(root, "sub"));
    await writeFile(path.join(root, "sub", "secret"), "inside");
    await expect(
      swappingSandbox("sub/secret", 1, "sub", outside).moveFile("sub/secret", "loot"),
    ).rejects.toThrow();
    expect(await readFile(path.join(outside, "secret"), "utf8")).toBe("OUTSIDE");
    expect(existsSync(path.join(root, "loot"))).toBe(false);
  });

  it("deleteFile and deleteDirectory do not remove through a swapped parent directory", async () => {
    await mkdir(path.join(root, "sub"));
    await writeFile(path.join(root, "sub", "f"), "inside");
    await expect(swappingSandbox("sub/f", 1, "sub", outside).deleteFile("sub/f")).rejects.toThrow();
    expect(existsSync(path.join(outside, "f"))).toBe(true);
    await rm(path.join(root, "sub"));
    await mkdir(path.join(root, "sub", "d"), { recursive: true });
    await expect(
      swappingSandbox("sub/d", 1, "sub", outside).deleteDirectory("sub/d", { recursive: true }),
    ).rejects.toThrow();
    expect(existsSync(path.join(outside, "d", "keep"))).toBe(true);
  });
});

describe("a root folder that does not exist yet", () => {
  it("is made by the first write, flat or nested, text or bytes", async () => {
    await rm(root, { recursive: true });
    await new LocalSandbox({ mode: "local", root, inheritEnv: false }).writeFile("notes.txt", "a");
    expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe("a");
    await rm(root, { recursive: true });
    const sandbox = new LocalSandbox({
      mode: "local",
      root: path.join(root, "deep"),
      inheritEnv: false,
    });
    await sandbox.writeFile("a/b/notes.txt", "b");
    expect(await readFile(path.join(root, "deep", "a", "b", "notes.txt"), "utf8")).toBe("b");
    await rm(root, { recursive: true });
    await new LocalSandbox({ mode: "local", root, inheritEnv: false }).writeFileBytes(
      "bytes.bin",
      new Uint8Array([1, 2, 3]),
    );
    expect([...(await readFile(path.join(root, "bytes.bin")))]).toEqual([1, 2, 3]);
  });

  it("keeps a folder made inside it confined when it is swapped for a link", async () => {
    await rm(root, { recursive: true });
    await expect(
      swappingSandbox("sub/f", 2, "sub", outside).writeFile("sub/f", "NEW"),
    ).rejects.toThrow();
    expect(await readFile(path.join(outside, "f"), "utf8")).toBe("OUTSIDE");
  });

  it("is not made through a dangling link that stands in its place", async () => {
    const linked = path.join(base, "linked-root");
    await symlink(path.join(outside, "missing"), linked);
    const sandbox = new LocalSandbox({ mode: "local", root: linked, inheritEnv: false });
    await expect(sandbox.writeFile("notes.txt", "NEW")).rejects.toThrow();
    await expect(sandbox.writeFile("a/notes.txt", "NEW")).rejects.toThrow();
    expect(existsSync(path.join(outside, "missing"))).toBe(false);
  });
});

describe("file operations stay correct on ordinary trees", () => {
  it("writes through an in-root symlink by replacing its target and keeping the link", async () => {
    const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });
    await writeFile(path.join(root, "real.txt"), "old");
    await symlink("real.txt", path.join(root, "alias.txt"));
    await sandbox.writeFile("alias.txt", "new");
    expect(await readFile(path.join(root, "real.txt"), "utf8")).toBe("new");
    expect(await sandbox.readFile("alias.txt")).toBe("new");
    await sandbox.copyFile("alias.txt", "copy.txt");
    expect(await readFile(path.join(root, "copy.txt"), "utf8")).toBe("new");
    await sandbox.moveFile("copy.txt", "moved.txt");
    await mkdir(path.join(root, "realdir"));
    await symlink("realdir", path.join(root, "linkdir"));
    await sandbox.writeFile("linkdir/new/deep.txt", "deep");
    expect(await readFile(path.join(root, "realdir", "new", "deep.txt"), "utf8")).toBe("deep");
    await sandbox.deleteFile("moved.txt");
    await mkdir(path.join(root, "tree", "inner"), { recursive: true });
    await writeFile(path.join(root, "tree", "inner", "x"), "x");
    await symlink(outside, path.join(root, "tree", "out"));
    await sandbox.deleteDirectory("tree", { recursive: true });
    expect(existsSync(path.join(root, "tree"))).toBe(false);
    expect(existsSync(path.join(outside, "d", "keep"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "readFile refuses a FIFO instead of blocking on it",
    async () => {
      const fifo = path.join(root, "pipe");
      expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
      const pending = new LocalSandbox({ mode: "local", root, inheritEnv: false }).readFile("pipe");
      const outcome = await Promise.race([
        pending.then(
          () => "read",
          () => "refused",
        ),
        new Promise((resolve) => setTimeout(resolve, 2_000, "blocked")),
      ]);
      // Release a blocked reader so the worker thread can finish either way.
      if (outcome === "blocked")
        await (await open(fifo, constants.O_WRONLY | constants.O_NONBLOCK)).close();
      expect(outcome).toBe("refused");
    },
  );
});
