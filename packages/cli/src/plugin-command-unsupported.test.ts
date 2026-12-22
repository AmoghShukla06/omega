/**
 * What `omega plugins add` recorded about contribution points v1 refuses must still be there when
 * `list` and `inspect` read it back.
 *
 * Measured before (GATE-RW-201, re-walk at f58c8374): `add --json` returned
 * `"unsupportedContributions":["hooks","providers"]` and `plugins.json` kept it, but `list --json` and
 * `inspect --json` both returned `[]` and the human `inspect` printed no "Declared, NOT loaded" line
 * — an affirmative "this plugin claimed nothing we refused" for a plugin that claimed two.
 *
 * The discriminating case is the whole point: every earlier pass used a plugin declaring NO
 * unsupported contributions, where `[]` is trivially correct.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { pluginCommand, type PluginCommandIo } from "./plugin-command.js";
import { pluginRegistryPath } from "./plugin-store.js";
import { OMEGA_PLUGIN_MANIFEST_PROTOCOL } from "@omega/core";

const roots: string[] = [];

function tmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

/** A plugin that declares two contribution points `omega-plugin/v1` does not implement. */
function writeDeclaringPlugin(): string {
  const root = tmp("omega-plugin-unsupported-");
  writeFileSync(path.join(root, "server.mjs"), "// stub mcp server\n");
  writeFileSync(
    path.join(root, "omega.plugin.json"),
    JSON.stringify({
      manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
      id: "qa.probe2",
      name: "QA Probe 2",
      version: "1.0.0",
      description: "Declares unsupported contribution points.",
      engines: { omega: "*" },
      contributes: {
        mcpServers: [{ name: "probe", command: "node", args: ["./server.mjs"] }],
        providers: [{ name: "hello" }],
        hooks: { preToolUse: "./hook.mjs" }
      }
    }, null, 2)
  );
  return root;
}

interface Capture {
  readonly io: PluginCommandIo;
  readonly text: () => string;
}

function capture(env: NodeJS.ProcessEnv): Capture {
  let text = "";
  return {
    io: { env, stdout: (chunk: string) => { text += chunk; }, now: () => "2026-09-11T00:00:00.000Z", confirm: async () => true },
    text: () => text
  };
}

async function installDeclaringPlugin(): Promise<NodeJS.ProcessEnv> {
  const env = { OMEGA_HOME: tmp("omega-home-unsupported-") } as NodeJS.ProcessEnv;
  const add = capture(env);
  expect(await pluginCommand(["add", writeDeclaringPlugin(), "--yes", "--json"], add.io)).toBe(0);
  // The claim `add` makes, which the rest of this suite holds the read paths to.
  expect((JSON.parse(add.text()) as Record<string, unknown>)["unsupportedContributions"]).toEqual(["hooks", "providers"]);
  return env;
}

describe("omega plugins — declared-but-unloaded contribution points survive the registry round trip", () => {
  it("keeps the recorded names in plugins.json", async () => {
    const env = await installDeclaringPlugin();
    const stored = JSON.parse(readFileSync(pluginRegistryPath(env), "utf8")) as {
      plugins: { manifest: { unsupportedContributions: string[] } }[];
    };
    expect(stored.plugins[0]?.manifest.unsupportedContributions).toEqual(["hooks", "providers"]);
  });

  it("reports them in list --json instead of an empty list", async () => {
    const env = await installDeclaringPlugin();
    const list = capture(env);
    expect(await pluginCommand(["list", "--json"], list.io)).toBe(0);
    const payload = JSON.parse(list.text()) as { plugins: { unsupportedContributions: string[] }[] };
    expect(payload.plugins[0]?.unsupportedContributions).toEqual(["hooks", "providers"]);
  });

  it("reports them in inspect --json instead of an empty list", async () => {
    const env = await installDeclaringPlugin();
    const inspect = capture(env);
    expect(await pluginCommand(["inspect", "qa.probe2", "--json"], inspect.io)).toBe(0);
    const payload = JSON.parse(inspect.text()) as { unsupportedContributions: string[] };
    expect(payload.unsupportedContributions).toEqual(["hooks", "providers"]);
  });

  it("prints the 'Declared, NOT loaded' line in the human inspect output", async () => {
    const env = await installDeclaringPlugin();
    const inspect = capture(env);
    expect(await pluginCommand(["inspect", "qa.probe2"], inspect.io)).toBe(0);
    expect(inspect.text()).toContain("Declared, NOT loaded: hooks, providers");
  });

  it("prints the 'declared, NOT loaded' line in the human list output", async () => {
    const env = await installDeclaringPlugin();
    const list = capture(env);
    expect(await pluginCommand(["list"], list.io)).toBe(0);
    expect(list.text()).toContain("declared, NOT loaded: hooks, providers");
  });

  it("still says nothing for a plugin that declares only supported contributions", async () => {
    // The absence must stay honest in the other direction: `[]` is the truth here, not a fallback.
    const root = tmp("omega-plugin-clean-");
    writeFileSync(path.join(root, "server.mjs"), "// stub mcp server\n");
    writeFileSync(
      path.join(root, "omega.plugin.json"),
      JSON.stringify({
        manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
        id: "qa.clean",
        name: "QA Clean",
        version: "1.0.0",
        description: "Declares only mcpServers.",
        engines: { omega: "*" },
        contributes: { mcpServers: [{ name: "probe", command: "node", args: ["./server.mjs"] }] }
      }, null, 2)
    );
    const env = { OMEGA_HOME: tmp("omega-home-clean-") } as NodeJS.ProcessEnv;
    const add = capture(env);
    expect(await pluginCommand(["add", root, "--yes", "--json"], add.io)).toBe(0);

    const inspect = capture(env);
    await pluginCommand(["inspect", "qa.clean", "--json"], inspect.io);
    expect((JSON.parse(inspect.text()) as { unsupportedContributions: string[] }).unsupportedContributions).toEqual([]);

    const human = capture(env);
    await pluginCommand(["inspect", "qa.clean"], human.io);
    expect(human.text()).not.toContain("NOT loaded");
  });
});
