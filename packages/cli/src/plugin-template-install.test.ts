import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scaffoldFiles } from "@omega/hub";
import { pluginCommand } from "./plugin-command.js";

describe("Hub plugin starter template install instructions", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeEnv(): NodeJS.ProcessEnv {
    const home = mkdtempSync(path.join(tmpdir(), "omega-plugin-tpl-home-"));
    dirs.push(home);
    return { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
  }

  async function runPlugin(
    args: string[],
    env: NodeJS.ProcessEnv,
  ): Promise<{ readonly code: number; readonly out: string }> {
    let out = "";
    const code = await pluginCommand(args, {
      env,
      stdout: (chunk: string) => {
        out += chunk;
      },
    });
    return { code, out };
  }

  it("documents --disabled for switched-off install, matches CLI defaults, and enables/removes cleanly", async () => {
    const work = mkdtempSync(path.join(tmpdir(), "omega-plugin-tpl-"));
    dirs.push(work);
    const scaffolded = scaffoldFiles({
      kind: "plugin",
      id: "sample-plugin",
      author: "example-user",
    });
    const byRel = new Map(scaffolded.map((entry) => [entry.rel, entry.content]));
    for (const { rel, content } of scaffolded) {
      const full = path.join(work, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
    }

    const readme = byRel.get("README.md") ?? "";
    const hubManifest = JSON.parse(byRel.get("omega.hub.json") ?? "{}") as { tagline?: string };
    expect(hubManifest.tagline ?? "").not.toMatch(/installed switched off/i);
    expect(readme).not.toMatch(/`omega plugins add` installs it switched off/i);
    expect(readme).toContain("omega plugins add ./plugin --disabled");

    // Extract the documented `omega plugins add ...` flags and execute against the scaffolded plugin directory.
    const addMatch = /omega plugins add\s+\S+([^\n]*)/.exec(readme);
    expect(addMatch).not.toBeNull();
    const extraFlags = addMatch![1]!.trim().split(/\s+/).filter(Boolean);
    expect(extraFlags).toContain("--disabled");

    const env = makeEnv();
    const pluginDir = path.join(work, "plugin");

    // 1. Following the documented install command leaves the plugin disabled.
    const addedDisabled = await runPlugin(["add", pluginDir, ...extraFlags, "--yes"], env);
    expect(addedDisabled.code).toBe(0);
    expect(addedDisabled.out).toContain("Status: disabled");

    const listDisabled = await runPlugin(["list"], env);
    expect(listDisabled.code).toBe(0);
    expect(listDisabled.out).toContain("community.greeter@1.0.0");
    expect(listDisabled.out).toContain("disabled");

    // 2. Enabling changes list status to available.
    const enabled = await runPlugin(["enable", "community.greeter"], env);
    expect(enabled.code).toBe(0);
    const listEnabled = await runPlugin(["list"], env);
    expect(listEnabled.code).toBe(0);
    expect(listEnabled.out).toContain("community.greeter@1.0.0");
    expect(listEnabled.out).toContain("available");

    // 3. Removing clears the record.
    const removed = await runPlugin(["remove", "community.greeter"], env);
    expect(removed.code).toBe(0);
    const listAfterRemove = await runPlugin(["list"], env);
    expect(listAfterRemove.code).toBe(0);
    expect(listAfterRemove.out).not.toContain("community.greeter");
  });
});
