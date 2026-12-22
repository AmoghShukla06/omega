/**
 * The tracked-secret probe restores reads only for plain files that really sit inside the workspace.
 * A committed symlink, a submodule entry, a working copy swapped for a link, or a secret entry that is
 * itself a link must never turn into a read allowance on whatever it points at. Profile text only: the
 * seatbelt enforcement itself is measured on macOS by sandbox-kernel-rules.test.ts.
 */
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildMacosSeatbeltProfile, deriveSandboxKernelRules } from "./index.js";

let base: string;
let root: string;
let outside: string;

function git(...args: string[]): void {
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: base,
    GIT_CONFIG_GLOBAL: path.join(base, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@e.test",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@e.test",
  };
  const result = spawnSync("git", ["-C", root, ...args], { env, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
}

/** Readable paths; `stores` are the default credential stores (none: the link points at an ordinary host folder). */
function readablePaths(
  protectedPaths: readonly string[],
  stores: readonly string[] = [],
): string[] {
  return deriveSandboxKernelRules({
    root,
    protectedPaths,
    defaultSecretPaths: stores,
  }).readableSecrets.map((entry) => entry.path);
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "omega-tracked-links-")));
  root = path.join(base, "ws");
  outside = path.join(base, "store");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(path.join(outside, "creds"), "fake\n");
  git("init", "-q");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("tracked secrets reopen reads only for plain files inside the workspace", () => {
  it("skips a committed symlink under a secret entry", async () => {
    await mkdir(path.join(root, ".ssh"));
    await writeFile(path.join(root, ".ssh", "config"), "Host example\n");
    await symlink("../../store/creds", path.join(root, ".ssh", "linked"));
    git("add", ".ssh");
    git("commit", "-qm", "init");
    const paths = readablePaths([".ssh"], [outside]);
    expect(paths).toContain(path.join(root, ".ssh", "config"));
    expect(paths.some((entry) => !entry.startsWith(`${root}${path.sep}`))).toBe(false);
    expect(paths).not.toContain(path.join(root, ".ssh", "linked"));
    const profile = buildMacosSeatbeltProfile(
      [root],
      deriveSandboxKernelRules({ root, protectedPaths: [".ssh"], defaultSecretPaths: [outside] }),
    );
    expect(profile.slice(profile.indexOf("(allow file-read-data"))).not.toContain(outside);
  });

  it("skips a secret entry that is itself a committed symlink", async () => {
    await symlink("../store", path.join(root, ".ssh"));
    git("add", ".ssh");
    git("commit", "-qm", "init");
    expect(readablePaths([".ssh"])).toEqual([]);
  });

  it("skips a tracked file whose working copy was swapped for a link", async () => {
    await mkdir(path.join(root, ".ssh"));
    await writeFile(path.join(root, ".ssh", "config"), "Host example\n");
    git("add", ".ssh");
    git("commit", "-qm", "init");
    await rm(path.join(root, ".ssh", "config"));
    await symlink("../../store/creds", path.join(root, ".ssh", "config"));
    expect(readablePaths([".ssh"])).toEqual([]);
  });

  it("skips a tracked file reached through a linked parent directory", async () => {
    await mkdir(path.join(root, "vault"));
    await writeFile(path.join(root, "vault", "creds"), "fake\n");
    git("add", "vault");
    git("commit", "-qm", "init");
    await rm(path.join(root, "vault"), { recursive: true });
    await symlink("../store", path.join(root, "vault"));
    expect(readablePaths(["vault"])).toEqual([]);
  });

  it("skips a submodule entry", async () => {
    await mkdir(path.join(root, ".ssh", "sub"), { recursive: true });
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},.ssh/sub`);
    expect(readablePaths([".ssh"])).toEqual([]);
  });

  it("keeps an operator downgrade denied when the entry is a link out of the workspace", async () => {
    await symlink("../store", path.join(root, "vault"));
    const rules = deriveSandboxKernelRules({
      root,
      protectedPaths: ["vault"],
      kernelReadableProtectedPaths: ["vault"],
    });
    expect(rules.readableSecrets).toEqual([]);
  });

  it("keeps it denied when the linked entry's name only starts with two dots", async () => {
    await symlink("../store", path.join(root, "..vault"));
    const rules = deriveSandboxKernelRules({
      root,
      protectedPaths: ["..vault"],
      kernelReadableProtectedPaths: ["..vault"],
    });
    expect(rules.readableSecrets).toEqual([]);
  });
});
