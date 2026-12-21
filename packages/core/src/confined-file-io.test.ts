/**
 * The confined file helpers pin the parent directory: a parent swapped for a link while a write is in
 * progress cannot carry the file out of the root.
 */
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileInside, replaceFileInside } from "./confined-file-io.js";

let base = "";
let root = "";
let outside = "";

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "omega-confined-io-")));
  root = path.join(base, "root");
  outside = path.join(base, "outside");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(path.join(outside, "f"), "OUTSIDE");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("replaceFileInside", () => {
  it("a parent swapped for a link while the bytes are written does not carry the file out of the root", async () => {
    await mkdir(path.join(root, "sub"));
    await replaceFileInside(root, path.join(root, "sub", "f"), async (handle) => {
      await handle.writeFile("NEW");
      await rename(path.join(root, "sub"), path.join(root, "moved"));
      await symlink(outside, path.join(root, "sub"));
    }).catch(() => undefined);
    expect(await readFile(path.join(outside, "f"), "utf8")).toBe("OUTSIDE");
    // Pinned by descriptor (Linux), the rename lands in the directory that was checked.
    if (process.platform === "linux")
      expect(await readFile(path.join(root, "moved", "f"), "utf8")).toBe("NEW");
  });

  it("refuses a target or a read that resolves out of the root", async () => {
    await symlink(path.join(outside, "f"), path.join(root, "link"));
    await expect(
      replaceFileInside(root, path.join(root, "link"), (handle) => handle.writeFile("NEW")),
    ).rejects.toMatchObject({ code: "EXDEV" });
    await expect(readFileInside(root, path.join(root, "link"))).rejects.toMatchObject({
      code: "EXDEV",
    });
    expect(await readFile(path.join(outside, "f"), "utf8")).toBe("OUTSIDE");
  });
});
