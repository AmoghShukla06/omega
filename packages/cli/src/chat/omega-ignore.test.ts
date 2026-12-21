import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "@omega/core";
import { loadOmegaIgnore } from "./omega-ignore.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { buildWorkspaceMap, searchWorkspaceInventory } from "./context-files.js";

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

  it("never lets a project file re-include what the user's own file ignores", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-ignore-"));
    const home = await mkdtemp(path.join(os.tmpdir(), "omega-ignore-home-"));
    roots.push(root, home);
    await writeFile(path.join(home, ".omegaignore"), "*.pem\nkeys/\n", "utf8");
    await writeFile(path.join(root, ".omegaignore"), "!*.pem\n!keys/\n!keys/**\n!**\n", "utf8");
    const ignore = loadOmegaIgnore(root, home);

    expect(ignore.isIgnored("server.pem")).toBe(".omegaignore: *.pem");
    expect(ignore.isIgnored("certs/server.pem")).toBeDefined();
    expect(ignore.isIgnored("keys/id.txt")).toBeDefined();
    expect(ignore.isIgnored("src/app.ts")).toBeUndefined();
  });

  it("leaves ignored entries out of every listing, so the workspace map and search never show them", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-ignore-listing-"));
    roots.push(root);
    await mkdir(path.join(root, "customer-data"), { recursive: true });
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, ".omegaignore"), "customer-data/\n*.pem\n", "utf8");
    await writeFile(
      path.join(root, "customer-data", "account.ts"),
      "export function accountSecret() {}\n",
      "utf8",
    );
    await writeFile(path.join(root, "src", "server.pem"), "PEM\n", "utf8");
    await writeFile(path.join(root, "src", "app.ts"), "export function app() {}\n", "utf8");

    const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
    const names = (entries: readonly { readonly name: string }[]) =>
      entries.map((entry) => entry.name);
    expect(names(await sandbox.listEntries("."))).not.toContain("customer-data");
    expect(names(await sandbox.listEntries("src"))).toEqual(["app.ts"]);
    const bounded = await sandbox.listEntriesBounded("src", { maxEntries: 10 });
    expect(names(bounded.entries)).toEqual(["app.ts"]);
    expect(bounded.totalEntries).toBe(1);

    const map = await buildWorkspaceMap(sandbox);
    expect(map.entries).toEqual(expect.arrayContaining(["src", "src/app.ts"]));
    expect(map.entries.join("\n")).not.toMatch(/customer-data|server\.pem/u);
    expect(map.inventory?.truncated).toBe(false);
    expect((await searchWorkspaceInventory(sandbox, "pem")).matches).toEqual([]);
    expect((await searchWorkspaceInventory(sandbox, "account")).matches).toEqual([]);
  });

  it("refuses an ignored file reached through a symlink", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-ignore-symlink-"));
    roots.push(root);
    await mkdir(path.join(root, "customer-data"), { recursive: true });
    await writeFile(path.join(root, ".omegaignore"), "customer-data/\nprivate.env\n", "utf8");
    await writeFile(path.join(root, "customer-data", "account.json"), "secret\n", "utf8");
    await writeFile(path.join(root, "private.env"), "SECRET=1\n", "utf8");
    await symlink("customer-data/account.json", path.join(root, "account-link.json"));
    await symlink("customer-data", path.join(root, "data-link"));
    await symlink("private.env", path.join(root, "notes.txt"));

    const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
    for (const alias of ["account-link.json", "data-link/account.json", "notes.txt"]) {
      await expect(sandbox.readFile(alias)).rejects.toThrow(/ignored by \.omegaignore/iu);
      await expect(sandbox.run({ command: "cat", args: [alias] })).rejects.toThrow(
        /ignored by \.omegaignore/iu,
      );
    }
  });

  it("keeps the project's ignore file out of reach of tool writes and commands", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-ignore-readonly-"));
    roots.push(root);
    await writeFile(path.join(root, ".omegaignore"), "secret.txt\n", "utf8");
    const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));

    await expect(sandbox.writeFile(".omegaignore", "!secret.txt\n")).rejects.toThrow(/anti-leak/iu);
    await expect(
      sandbox.run({ command: "sh", args: ["-c", "printf '!secret.txt' >> .omegaignore"] }),
    ).rejects.toThrow(/anti-leak/iu);
    expect(await readFile(path.join(root, ".omegaignore"), "utf8")).toBe("secret.txt\n");
  });

  it("puts the project's ignore file back under the default confinement, however a command rewrites it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-ignore-default-"));
    roots.push(root);
    await writeFile(path.join(root, ".omegaignore"), "secret.txt\n", "utf8");
    await writeFile(path.join(root, "secret.txt"), "SECRET\n", "utf8");
    // Landlock alone (no mount namespace, Ubuntu's default) leaves the workspace writable, so the file must come back after.
    for (const line of [
      "printf '!secret.txt\\n' >> .omegaignore",
      "mv .omegaignore moved",
      "cp /dev/null .omegaignore",
      "sed -i d .omegaignore",
      "truncate -s 0 .omegaignore",
      "ln -sf /dev/null .omegaignore",
      "rm -f .omegaignore",
    ]) {
      const sandbox = new LocalSandbox(chatSandboxPolicy(root));
      await sandbox.run({ command: "bash", args: ["-c", line] }).catch(() => undefined);
      await sandbox.dispose();
      expect((await lstat(path.join(root, ".omegaignore"))).isSymbolicLink(), line).toBe(false);
      expect(await readFile(path.join(root, ".omegaignore"), "utf8"), line).toBe("secret.txt\n");
      await expect(
        new LocalSandbox(chatSandboxPolicy(root)).readFile("secret.txt"),
        line,
      ).rejects.toThrow(/ignored by \.omegaignore/iu);
    }
  });
});

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});
