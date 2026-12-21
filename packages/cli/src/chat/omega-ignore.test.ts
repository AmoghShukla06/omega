import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "@omega/core";
import { loadOmegaIgnore } from "./omega-ignore.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";

const roots: string[] = [];

describe(".omegaignore", () => {
  it("loads user and project rules with gitignore-style matching and negation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-ignore-"));
    const home = await mkdtemp(path.join(os.tmpdir(), "omega-ignore-home-"));
    roots.push(root, home);
    await writeFile(path.join(home, ".omegaignore"), "*.local\n", "utf8");
    await writeFile(
      path.join(root, ".omegaignore"),
      "customer-data/\n!customer-data/example.txt\n",
      "utf8",
    );
    const ignore = loadOmegaIgnore(root, home);

    expect(ignore.files).toEqual([
      path.join(home, ".omegaignore"),
      path.join(root, ".omegaignore"),
    ]);
    expect(ignore.isIgnored("config.local")).toContain(".omegaignore");
    expect(ignore.isIgnored("customer-data/private.json")).toContain(".omegaignore");
    expect(ignore.isIgnored("customer-data/example.txt")).toBeUndefined();
    expect(ignore.isIgnored("src/app.ts")).toBeUndefined();
  });

  it("refuses ignored file reads, hides ignored listings, and protects pinned-path validation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-ignore-sandbox-"));
    roots.push(root);
    await mkdir(path.join(root, "customer-data"), { recursive: true });
    await writeFile(path.join(root, ".omegaignore"), "customer-data/\nprivate.env\n", "utf8");
    await writeFile(path.join(root, "customer-data", "account.json"), "secret\n", "utf8");
    await writeFile(path.join(root, "private.env"), "SECRET=1\n", "utf8");
    await writeFile(path.join(root, "README.md"), "safe\n", "utf8");

    const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
    await expect(sandbox.readFile("customer-data/account.json")).rejects.toThrow(
      /ignored by \.omegaignore/iu,
    );
    await expect(sandbox.readFile("private.env")).rejects.toThrow(/ignored by \.omegaignore/iu);
    await expect(sandbox.listFiles(".")).resolves.not.toContain("private.env");
    await expect(sandbox.listFiles(".")).resolves.not.toContain("customer-data");
    await expect(sandbox.readFile("README.md")).resolves.toBe("safe\n");
  });
});

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});
