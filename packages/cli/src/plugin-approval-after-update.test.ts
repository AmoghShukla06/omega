import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { resolveOmegaPluginCommands, type InstalledOmegaPlugin } from "@omega/core";
import { pluginCommand } from "./plugin-command.js";
import { pluginIntegrityCheck, pluginRegistryPath, readPluginRegistry } from "./plugin-store.js";

// An update must not undo an approval. The fingerprints below were recorded by `omega plugins add` of the published
// CLI 1.9.0 (1.8.3 records the same ones), and of a build made before an empty `commands` list was left out of the
// digest, for the plugin that `writePlugin` writes.

interface Recorded {
  readonly declares: string;
  readonly commands: readonly unknown[] | undefined;
  readonly released: string;
  readonly earlierBuild: string;
}
const RECORDED: readonly Recorded[] = [
  {
    declares: "no commands",
    commands: undefined,
    released: "40fcce5e14b33abe63528e32821e6066f3f41b1d86ed92a81972e12a07044638",
    earlierBuild: "03fa6f92be7eab4ca8655e27a9f3cb7ad50a802acee5363eecaef9e225b30803",
  },
  {
    declares: "an empty list",
    commands: [],
    released: "86184ed765f8942891e6ceecb5201b35dcf6529a328a75e4bf3862079c72ea5c",
    earlierBuild: "d629c91162e4a7b117ae9accbf6a09583213df0cb04d066a3c9fda3c7b5931a1",
  },
  {
    declares: "names only",
    commands: ["notes"],
    released: "c4afa2c5dbf09f3ad000f068c96aab0e71f3e8ddc6b8aa25cbabb9ca3f7a228e",
    earlierBuild: "dcf0f0186a07adbdaf6a2462a938198928e18d645c7f846fda3d9d23e93fcf7d",
  },
  {
    declares: "a prompt command",
    commands: [{ name: "sum", prompt: "Summarise the notes." }],
    released: "7793313e5dc1e942dd311a6a3d9b988e28f208ab16005cbf93be8cd79904d0d8",
    earlierBuild: "c1552a5469bc09ba7fbe9c40210f442b2601dea121d1b8789874e38fde362b4e",
  },
];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writePlugin(commands: readonly unknown[] | undefined, command = "node"): string {
  const root = path.join(mkdtempSync(path.join(tmpdir(), "omega-plugin-update-")), "plugin");
  dirs.push(path.dirname(root));
  mkdirSync(root);
  writeManifest(root, commands, command);
  writeFileSync(path.join(root, "server.mjs"), "// notes server\n");
  return root;
}

function writeManifest(
  root: string,
  commands: readonly unknown[] | undefined,
  command = "node",
): void {
  writeFileSync(
    path.join(root, "omega.plugin.json"),
    JSON.stringify({
      manifest: "omega-plugin/v1",
      id: "acme.notes",
      name: "Notes",
      version: "1.0.0",
      description: "Keeps notes.",
      engines: { omega: ">=1.0.0" },
      config: [{ name: "NOTES_FILE", description: "Where notes go", required: true }],
      contributes: {
        mcpServers: [
          {
            name: "notes",
            command,
            args: ["${pluginRoot}/server.mjs"],
            env: { NOTES_FILE: "${config:NOTES_FILE}" },
          },
        ],
        ...(commands === undefined ? {} : { commands }),
      },
    }),
  );
}

/** plugins.json as the published CLI wrote it: the manifest it kept, and the fingerprint it recorded. */
function installed(
  root: string,
  fingerprint: string,
  declaresCommands: boolean,
): { readonly env: NodeJS.ProcessEnv; readonly plugin: InstalledOmegaPlugin } {
  const env = { OMEGA_HOME: path.join(path.dirname(root), "home") } as NodeJS.ProcessEnv;
  mkdirSync(env["OMEGA_HOME"] as string);
  writeFileSync(
    pluginRegistryPath(env),
    JSON.stringify({
      protocol: "omega-plugins/v1",
      plugins: [
        {
          id: "acme.notes",
          version: "1.0.0",
          root,
          enabled: true,
          installedAt: "2026-12-01T00:00:00.000Z",
          source: { kind: "local", path: root },
          manifest: {
            manifest: "omega-plugin/v1",
            id: "acme.notes",
            name: "Notes",
            version: "1.0.0",
            description: "Keeps notes.",
            engines: { omega: ">=1.0.0" },
            config: [
              { name: "NOTES_FILE", description: "Where notes go", required: true, secret: true },
            ],
            contributes: {
              mcpServers: [
                {
                  command: "node",
                  name: "notes",
                  args: ["${pluginRoot}/server.mjs"],
                  env: { NOTES_FILE: "${config:NOTES_FILE}" },
                  headers: {},
                },
              ],
            },
            unsupportedContributions: declaresCommands ? ["commands"] : [],
          },
          integrity: {
            algorithm: "sha256",
            manifestSha256: "0",
            filesSha256: "0",
            fingerprint,
            files: [],
            digest: 2,
            walk: 2,
            dependencies: {
              packages: 0,
              files: 0,
              sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            },
          },
        },
      ],
    }),
  );
  const plugin = readPluginRegistry(env).plugins[0];
  if (plugin === undefined) throw new Error("the record was not read");
  return { env, plugin };
}

describe("a plugin approved before an update", () => {
  for (const { declares, commands, released, earlierBuild } of RECORDED) {
    for (const [by, fingerprint] of [
      ["1.9.0", released],
      ["an earlier build", earlierBuild],
    ] as const) {
      it(`that declares ${declares}, recorded by ${by}: unchanged files are ok, a real change is drift`, () => {
        const root = writePlugin(commands);
        const { plugin } = installed(root, fingerprint, commands !== undefined);
        expect(pluginIntegrityCheck(plugin)).toEqual({ status: "ok" });

        writeFileSync(path.join(root, "server.mjs"), "// another server\n");
        expect(pluginIntegrityCheck(plugin).status).toBe("drifted");
        writeFileSync(path.join(root, "server.mjs"), "// notes server\n");
        expect(pluginIntegrityCheck(plugin).status).toBe("ok");

        writeManifest(root, commands, "bash");
        expect(pluginIntegrityCheck(plugin).status).toBe("drifted");
        for (const other of [
          undefined,
          [],
          ["other"],
          [{ name: "other", prompt: "Something else." }],
        ]) {
          if (JSON.stringify(other) === JSON.stringify(commands)) continue;
          writeManifest(root, other);
          expect(pluginIntegrityCheck(plugin).status, JSON.stringify(other)).toBe("drifted");
        }
      });
    }
  }

  it("does not gain prompt commands that were not loaded when it was approved, until it is added again", async () => {
    const { commands, released } = RECORDED[3]!;
    const root = writePlugin(commands);
    const { env, plugin } = installed(root, released, true);
    const offered = (from: InstalledOmegaPlugin) =>
      resolveOmegaPluginCommands([from], {
        env: { NOTES_FILE: "notes.json" },
        omegaVersion: "1.9.0",
        integrityOf: pluginIntegrityCheck,
      }).commands.map((command) => command.name);
    expect(offered(plugin)).toEqual([]);
    expect(await pluginCommand(["add", root, "--yes"], { env, stdout: () => {} })).toBe(0);
    expect(offered(readPluginRegistry(env).plugins[0]!)).toEqual(["/plugin:acme.notes:sum"]);
  });

  it("a plugin without prompt commands is recorded with the fingerprint 1.9.0 records", async () => {
    const { commands, released } = RECORDED[0]!;
    const root = writePlugin(commands);
    const env = { OMEGA_HOME: path.join(path.dirname(root), "home") } as NodeJS.ProcessEnv;
    expect(await pluginCommand(["add", root, "--yes"], { env, stdout: () => {} })).toBe(0);
    expect(readPluginRegistry(env).plugins[0]!.integrity.fingerprint).toBe(released);
  });
});
