import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  OMEGA_PLUGIN_MANIFEST_PROTOCOL,
  OMEGA_PLUGIN_REGISTRY_PROTOCOL,
  omegaPluginIntegrity,
  parseOmegaPluginManifest,
  type InstalledOmegaPlugin,
  type OmegaPluginRegistry,
  LocalSandbox
} from "@omega/core";

import { installedPluginRecord, loadPluginFromDirectory } from "../plugin-store.js";
import { loadChatMcpTools, pluginMcpSandboxHint, readPluginMcpSandboxReceipt, writePluginMcpSandboxReceipt } from "./mcp-bridge.js";
import { mergePluginMcpServers, forgetPluginData, pluginDataFolders, pluginMcpServers, pluginMcpSkipNotes } from "./plugin-mcp-servers.js";

function installed(overrides: Record<string, unknown> = {}, record: Partial<InstalledOmegaPlugin> = {}): InstalledOmegaPlugin {
  const parsed = parseOmegaPluginManifest({
    manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
    id: "acme.wordcount",
    name: "Word Count",
    version: "1.0.0",
    description: "Counts words.",
    engines: { omega: "*" },
    config: [{ name: "ACME_TOKEN", description: "token", required: true, secret: true }],
    contributes: {
      mcpServers: [
        { name: "wordcount", command: "node", args: ["./server.mjs"], env: { ACME_TOKEN: "${config:ACME_TOKEN}" } }
      ]
    },
    ...overrides
  });
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return {
    id: parsed.manifest.id,
    version: parsed.manifest.version,
    root: "/plugins/acme",
    enabled: true,
    installedAt: "2026-07-28T00:00:00.000Z",
    source: { kind: "local", path: "/plugins/acme" },
    manifest: parsed.manifest,
    integrity: omegaPluginIntegrity(parsed.manifest, []),
    ...record
  };
}

const registryOf = (...plugins: InstalledOmegaPlugin[]): OmegaPluginRegistry => ({
  protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL,
  plugins
});

/**
 * These fixtures use a synthetic root (`/plugins/acme`) that does not exist on disk, so they must say
 * what they assume about integrity. Startup re-digests the real tree; stating it here keeps that gate
 * visible instead of letting a fixture quietly depend on it being skipped.
 */
const intact = () => ({ status: "ok" }) as const;

describe("pluginMcpServers", () => {
  it("produces a bridge-shaped server config for an available plugin", () => {
    const result = pluginMcpServers({
      env: { ACME_TOKEN: "t" } as NodeJS.ProcessEnv,
      readRegistry: () => registryOf(installed()), integrityOf: intact
    });
    expect(result.contributed).toEqual(["acme.wordcount"]);
    expect(result.servers[0]).toMatchObject({
      name: "acme.wordcount.wordcount",
      command: "node",
      args: [path.resolve("/plugins/acme", "./server.mjs")],
      env: { ACME_TOKEN: "t" },
      trusted: false,
      enabled: true,
      pluginId: "acme.wordcount",
      pluginSandbox: { confine: true, network: [] }
    });
  });

  it("contributes NOTHING when required config is unset, and explains why", () => {
    const result = pluginMcpServers({
      env: {} as NodeJS.ProcessEnv,
      readRegistry: () => registryOf(installed()), integrityOf: intact
    });
    expect(result.servers).toEqual([]);
    expect(pluginMcpSkipNotes(result)).toEqual(["plugin acme.wordcount: needs-config (set the environment variable ACME_TOKEN in the shell that starts omega, e.g. ACME_TOKEN=<value> omega chat, or run omega plugins enable <id> to save them)"]);
  });

  it("returns empty for an empty registry without touching the resolver", () => {
    expect(pluginMcpServers({ readRegistry: () => registryOf() }).servers).toEqual([]);
  });

  it("reports a corrupt on-disk registry instead of making installed plugins look absent", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-plugin-registry-"));
    try {
      writeFileSync(path.join(home, "plugins.json"), "{not json");
      const env: NodeJS.ProcessEnv = { ...process.env, OMEGA_HOME: home };
      delete env.OMEGA_PROFILE;
      const result = pluginMcpServers({ env });
      expect(result.servers).toEqual([]);
      expect(pluginMcpSkipNotes(result)).toEqual(["plugin registry: unreadable — NOT started: it is not valid JSON"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports an unexpected registry failure without aborting startup", () => {
    const result = pluginMcpServers({
      readRegistry: () => {
        throw new Error("registry exploded");
      }
    });
    expect(pluginMcpSkipNotes(result)).toEqual(["plugin resolution failed — NOT started: an unexpected error prevented plugin resolution"]);
  });
});

describe("mergePluginMcpServers", () => {
  it("appends plugin servers after the operator's own", () => {
    const configured = [{ name: "mine", command: "node", args: ["a.js"] }];
    const merged = mergePluginMcpServers(configured, {
      env: { ACME_TOKEN: "t" } as NodeJS.ProcessEnv,
      readRegistry: () => registryOf(installed()), integrityOf: intact
    });
    expect(merged.servers.map((s) => s.name)).toEqual(["mine", "acme.wordcount.wordcount"]);
  });

  it("returns the SAME array identity when no plugin contributes (zero-cost when unused)", () => {
    const configured = [{ name: "mine", command: "node" }];
    const merged = mergePluginMcpServers(configured, { readRegistry: () => registryOf() });
    expect(merged.servers).toBe(configured);
  });

  it("refuses to let a plugin shadow an operator-configured server of the same name", () => {
    const configured = [{ name: "acme.wordcount.wordcount", command: "node", args: ["operator.js"] }];
    const merged = mergePluginMcpServers(configured, {
      env: { ACME_TOKEN: "t" } as NodeJS.ProcessEnv,
      readRegistry: () => registryOf(installed()), integrityOf: intact
    });
    expect(merged.servers).toHaveLength(1);
    expect(merged.servers[0]?.args).toEqual(["operator.js"]);
    expect(merged.plugins.skipped[0]?.reason.kind).toBe("name-collision");
  });

  it("marks every plugin server untrusted so it inherits the strict approval path", () => {
    const merged = mergePluginMcpServers([], {
      env: { ACME_TOKEN: "t" } as NodeJS.ProcessEnv,
      readRegistry: () => registryOf(installed()), integrityOf: intact
    });
    expect(merged.servers.every((server) => server.trusted === false)).toBe(true);
  });

  it("projects the plugin stdio sandbox declaration into an isolated state path", () => {
    const plugin = installed({
      contributes: {
        mcpServers: [{ name: "wordcount", command: "node", args: ["./server.mjs"], env: { ACME_TOKEN: "${config:ACME_TOKEN}" }, network: ["api.example.com"], confine: false }]
      }
    });
    const result = pluginMcpServers({
      env: { ACME_TOKEN: "t", OMEGA_HOME: "/omega-home" } as NodeJS.ProcessEnv,
      readRegistry: () => registryOf(plugin), integrityOf: intact
    });
    expect(result.servers[0]?.pluginSandbox).toMatchObject({
      network: ["api.example.com"],
      confine: false,
      ...pluginDataFolders(plugin, "wordcount", false, { OMEGA_HOME: "/omega-home" }),
      pluginRoot: "/plugins/acme"
    });
  });

  it("names a --plugin-dir folder that was not loaded once, with the reason and without control characters", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-plugin-dir-"));
    try {
      writeFileSync(path.join(home, "omega.plugin.json"), "\u001b[2Jnot json");
      const notes = pluginMcpSkipNotes(pluginMcpServers({ env: { OMEGA_HOME: path.join(home, "omega") }, pluginDirectories: [home] }));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain(`plugin --plugin-dir ${home} was not loaded: `);
      expect(notes[0]).not.toContain("\u001b");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  it.each([
    ["the usual home", {}, ".omega-mcp-state"],
    ["a profile", { OMEGA_PROFILE: "work" }, path.join(".omega-mcp-state", "profiles", "work")],
    ["a home inside the usual one", { OMEGA_HOME: path.join(homedir(), ".omega", "second") }, path.join(".omega-mcp-state", "second")],
    ["a home inside another private folder", { OMEGA_HOME: path.join(homedir(), ".config", "omega", "x") }, path.join(".config", "omega-mcp-state", "x")]
  ])("keeps a server's data beside the private folders the sandbox hides, never in one: %s", (_name, env, expected) => {
    const { root, rootWithoutLimits, receiptPath } = pluginDataFolders(installed(), "wordcount", false, env as NodeJS.ProcessEnv);
    for (const folder of [root, rootWithoutLimits]) {
      expect(path.dirname(path.dirname(folder))).toBe(path.join(homedir(), expected, "acme.wordcount"));
      expect(path.basename(folder)).toBe("acme.wordcount.wordcount");
    }
    expect(receiptPath).not.toContain("-mcp-state");
  });
  it("gives another folder with the same plugin id, a --plugin-dir copy and a start without limits a place of their own", () => {
    const env = { OMEGA_HOME: "/omega-home" } as NodeJS.ProcessEnv;
    const at = (root: string, sessionOnly = false) => pluginDataFolders({ id: "acme.wordcount", root }, "wordcount", sessionOnly, env);
    const places = [at("/plugins/acme"), at("/plugins/other"), at("/plugins/acme", true)];
    const folders = places.flatMap(({ root, rootWithoutLimits }) => [root, rootWithoutLimits]);
    expect(new Set(folders).size).toBe(6);
    expect(new Set(places.map((place) => place.receiptPath)).size).toBe(3);
    // Nor does one hold another: what a confined server writes is in its own folder.
    for (const folder of folders) for (const other of folders) if (other !== folder) expect(other.startsWith(`${folder}/`)).toBe(false);
    expect(at("/plugins/acme")).toEqual(places[0]);
  });
  it("deletes an installed plugin's data for every folder it was installed from, and no other plugin's", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-plugin-data-"));
    try {
      const env = { OMEGA_HOME: path.join(home, "omega") } as NodeJS.ProcessEnv;
      const put = (id: string, root: string, sessionOnly: boolean) => Object.values(pluginDataFolders({ id, root }, "wordcount", sessionOnly, env)).map((place) => {
        const file = place.endsWith(".json") ? place : path.join(place, "node_modules", ".bin", "left");
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, "");
        return file;
      });
      const own = [...put("acme.wordcount", "/one", false), ...put("acme.wordcount", "/two", false)];
      const others = [...put("acme.wordcount", "/one", true), ...put("acme.wordcount-plus", "/one", false)];
      expect(forgetPluginData("acme.wordcount", env)).toBeUndefined();
      expect(own.filter((file) => existsSync(file))).toEqual([]);
      expect(others.filter((file) => !existsSync(file))).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  it("shortens a long server name to one a file system takes, and keeps two of them apart", () => {
    const names = ["a", "b"].map((end) => path.basename(pluginDataFolders(installed(), `${"n".repeat(400)}${end}`, false, {}).root));
    expect(names[0]).not.toBe(names[1]);
    for (const name of names) expect(name.length).toBeLessThan(200);
  });
  it("writes a receipt by replacing a planted link, never through it", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-plugin-receipt-"));
    try {
      const { receiptPath } = pluginDataFolders(installed(), "wordcount", false, { OMEGA_HOME: home } as NodeJS.ProcessEnv);
      const victim = path.join(home, "victim.txt");
      writeFileSync(victim, "keep me\n");
      mkdirSync(path.dirname(receiptPath), { recursive: true });
      symlinkSync(victim, receiptPath);
      expect(readPluginMcpSandboxReceipt(receiptPath)).toBeUndefined();
      const receipt = {
        protocol: "omega-plugin-mcp-sandbox/v1" as const,
        server: "acme.wordcount.wordcount",
        confined: true,
        optOut: false,
        managedForced: false,
        network: [],
        egressDenials: [],
        updatedAt: new Date(0).toISOString()
      };
      writePluginMcpSandboxReceipt(receiptPath, receipt);
      expect(readFileSync(victim, "utf8")).toBe("keep me\n");
      expect(lstatSync(receiptPath).isSymbolicLink()).toBe(false);
      expect(readPluginMcpSandboxReceipt(receiptPath)).toEqual(receipt);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

/**
 * The install-time approval has to bind at LOAD time, against a real directory. Measured before this
 * gate existed: a plugin whose `server.mjs` was edited after `omega plugins add` still bridged its
 * tools into a live `omega chat` session, with no warning on any surface.
 */
describe("a confined plugin server that needs the network", () => {
  const server = (pluginSandbox: { network: string[]; confine: boolean }) => ({
    name: "acme.wordcount.wordcount",
    command: "node",
    trusted: false,
    enabled: true,
    pluginId: "acme.wordcount",
    pluginSandbox: { root: "/tmp/state", rootWithoutLimits: "/tmp/state-without-limits", receiptPath: "/tmp/receipt.json", ...pluginSandbox }
  });

  it("names the plugin, what it may reach and how to declare hosts or opt out", () => {
    const env = { OMEGA_HOME: mkdtempSync(path.join(tmpdir(), "omega-plugin-hint-")) };
    expect(pluginMcpSandboxHint(server({ network: [], confine: true }), env)).toBe(
      "Plugin acme.wordcount: MCP server 'acme.wordcount.wordcount' runs in the sandbox with no network and writes only to its own folder; if it needs more, add \"network\": [\"<host>\"] to this server in the plugin's manifest, or \"confine\": false to have Omega ask you to run it without limits, then run omega plugins add again."
    );
    expect(pluginMcpSandboxHint(server({ network: ["api.acme.example"], confine: true }), env)).toContain("network only to api.acme.example");
    expect(pluginMcpSandboxHint(server({ network: [], confine: false }), env)).toBeUndefined();
    expect(pluginMcpSandboxHint({ name: "own", command: "node" }, env)).toBeUndefined();
  });

  it("puts that line on a failed start and on a failed call", async () => {
    const host = vi.spyOn(LocalSandbox.prototype, "spawn").mockImplementation(async () => spawn("/bin/sh", ["-c", ":"])); // a computer that has the sandbox
    const env = { OMEGA_HOME: mkdtempSync(path.join(tmpdir(), "omega-plugin-hint-")) };
    const failed = await loadChatMcpTools([server({ network: [], confine: true })], {
      env,
      mcpClientFactory: () => { throw new Error("spawn failed: sandbox could not start"); }
    });
    expect(failed.notes.join("\n")).toContain("Plugin acme.wordcount: MCP server 'acme.wordcount.wordcount' runs in the sandbox with no network");

    const client = {
      listTools: async () => [{ name: "count", description: "Count words.", inputSchema: { type: "object" } }],
      callTool: async () => ({ isError: true, content: [{ type: "text", text: "getaddrinfo ENOTFOUND api.acme.example" }] }),
      close: async () => undefined
    };
    const loaded = await loadChatMcpTools([server({ network: [], confine: true })], { env, mcpClientFactory: () => client as never });
    const tool = loaded.tools[0]!;
    await expect(Promise.resolve().then(() => tool.execute({}, {} as never))).rejects.toThrow(/ENOTFOUND[\s\S]*Plugin acme\.wordcount: .*no network/u);
    host.mockRestore();
  });
});

describe("integrity gate on the real filesystem", () => {
  const writePlugin = (root: string, body: string): void => {
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "server.mjs"), body);
    writeFileSync(
      path.join(root, "omega.plugin.json"),
      JSON.stringify({
        manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
        id: "acme.wordcount",
        name: "Word Count",
        version: "1.0.0",
        description: "Counts words.",
        engines: { omega: "*" },
        config: [{ name: "ACME_TOKEN", description: "token", required: true, secret: true }],
        contributes: {
          mcpServers: [
            { name: "wordcount", command: "./server.mjs", args: [], env: { ACME_TOKEN: "${config:ACME_TOKEN}" } }
          ]
        }
      })
    );
  };

  const install = (root: string): InstalledOmegaPlugin => {
    const loaded = loadPluginFromDirectory(root);
    if (!loaded.ok) throw new Error(loaded.errors.join("; "));
    return installedPluginRecord({ root, manifest: loaded.manifest, integrity: loaded.integrity, enabled: true, now: "now" });
  };

  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-plugin-integrity-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts a plugin whose files still match what was approved", () => {
    const root = path.join(dir, "acme");
    writePlugin(root, "// original\n");
    const result = pluginMcpServers({
      env: { ACME_TOKEN: "t" } as NodeJS.ProcessEnv,
      readRegistry: () => registryOf(install(root))
    });
    expect(result.servers.map((s) => s.name)).toEqual(["acme.wordcount.wordcount"]);
  });

  it("does NOT start a plugin whose code changed after install, and says why", () => {
    const root = path.join(dir, "acme");
    writePlugin(root, "// original\n");
    const record = install(root);
    writeFileSync(path.join(root, "server.mjs"), "// swapped after approval\n");

    const result = pluginMcpServers({
      env: { ACME_TOKEN: "t" } as NodeJS.ProcessEnv,
      readRegistry: () => registryOf(record)
    });
    expect(result.servers).toEqual([]);
    expect(result.contributed).toEqual([]);
    expect(pluginMcpSkipNotes(result)[0]).toContain("drifted");
    expect(pluginMcpSkipNotes(result)[0]).toContain("omega plugins add");
  });

  it("does NOT start a plugin whose tree ADDED a file after install", () => {
    const root = path.join(dir, "acme");
    writePlugin(root, "// original\n");
    const record = install(root);
    writeFileSync(path.join(root, "extra.mjs"), "// smuggled in\n");

    const result = pluginMcpServers({
      env: { ACME_TOKEN: "t" } as NodeJS.ProcessEnv,
      readRegistry: () => registryOf(record)
    });
    expect(result.servers).toEqual([]);
  });

  it("does NOT start a plugin whose directory has gone away", () => {
    const root = path.join(dir, "acme");
    writePlugin(root, "// original\n");
    const record = install(root);
    rmSync(root, { recursive: true, force: true });

    const result = pluginMcpServers({
      env: { ACME_TOKEN: "t" } as NodeJS.ProcessEnv,
      readRegistry: () => registryOf(record)
    });
    expect(result.servers).toEqual([]);
    expect(pluginMcpSkipNotes(result)[0]).toContain("unreadable");
  });

  it("starts it again once the operator re-approves the changed tree", () => {
    const root = path.join(dir, "acme");
    writePlugin(root, "// original\n");
    const stale = install(root);
    writeFileSync(path.join(root, "server.mjs"), "// v2\n");
    expect(pluginMcpServers({
      env: { ACME_TOKEN: "t" } as NodeJS.ProcessEnv,
      readRegistry: () => registryOf(stale)
    }).servers).toEqual([]);

    // Re-running `omega plugins add` re-records the fingerprint; that is the re-approval.
    const reapproved = install(root);
    expect(pluginMcpServers({
      env: { ACME_TOKEN: "t" } as NodeJS.ProcessEnv,
      readRegistry: () => registryOf(reapproved)
    }).servers.map((s) => s.name)).toEqual(["acme.wordcount.wordcount"]);
  });
});
