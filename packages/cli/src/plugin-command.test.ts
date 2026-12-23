import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pluginMcpServers } from "./chat/plugin-mcp-servers.js";
import { knownSecretValues } from "./connect/known-secret-values.js";
import { mcpCommand } from "./mcp-command.js";
import { pluginCommand, type PluginCommandIo } from "./plugin-command.js";
import { pluginRegistryPath, readPluginRegistry } from "./plugin-store.js";
import { OMEGA_PLUGIN_MANIFEST_PROTOCOL, resolveOmegaPluginPlaceholders } from "@omega/core";

const roots: string[] = [];

function tmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop() as string;
    rmSync(dir, { recursive: true, force: true });
  }
});

function writePlugin(overrides: Record<string, unknown> = {}, files: Record<string, string> = {}): string {
  const root = tmp("omega-plugin-");
  writeFileSync(path.join(root, "server.mjs"), "// stub mcp server\n");
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), content);
  }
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
          { name: "wordcount", command: "node", args: ["./server.mjs"], env: { ACME_TOKEN: "${config:ACME_TOKEN}" } }
        ]
      },
      ...overrides
    }, null, 2)
  );
  return root;
}

interface Harness {
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly out: () => string;
  readonly io: PluginCommandIo;
}

function harness(extraEnv: Record<string, string> = {}): Harness {
  const home = tmp("omega-home-");
  const env = { OMEGA_HOME: home, ...extraEnv } as NodeJS.ProcessEnv;
  let text = "";
  return {
    home,
    env,
    out: () => text,
    io: {
      env,
      stdout: (chunk: string) => { text += chunk; },
      now: () => "2026-07-28T00:00:00.000Z",
      confirm: async () => true
    }
  };
}

describe("omega plugins registry safety", () => {
  it("concurrent adds from separate commands all land (no lost update)", async () => {
    const h = harness();
    const ids = Array.from({ length: 6 }, (_, i) => `acme.p${i}`);
    const codes = await Promise.all(ids.map((id) => pluginCommand(["add", writePlugin({ id }), "--yes"], h.io)));
    expect(codes).toEqual(ids.map(() => 0));
    expect(readPluginRegistry(h.env).plugins.map((p) => p.id).sort()).toEqual(ids);
  });

  it("add, enable, disable and remove refuse a corrupt registry and leave it untouched", async () => {
    const h = harness();
    expect(await pluginCommand(["add", writePlugin(), "--yes"], h.io)).toBe(0);
    const file = pluginRegistryPath(h.env);
    writeFileSync(file, "{corrupt");
    for (const args of [["add", writePlugin({ id: "acme.other" }), "--yes"], ["disable", "acme.wordcount"], ["enable", "acme.wordcount"], ["remove", "acme.wordcount"]]) {
      expect(await pluginCommand(args, h.io)).toBe(1);
    }
    expect(readFileSync(file, "utf8")).toBe("{corrupt");
    expect(h.out()).toMatch(/Refusing to change the plugin registry/);
  });
});

describe("omega plugins add", () => {
  it("refuses a plugin that is incompatible with this Omega version", async () => {
    const h = harness();
    const code = await pluginCommand(["add", writePlugin({ engines: { omega: ">=999.0.0" } }), "--yes"], h.io);
    expect(code).toBe(1);
    expect(h.out()).toContain("incompatible Omega version");
    expect(h.out()).toContain(">=999.0.0");
    expect(readPluginRegistry(h.env).plugins).toEqual([]);
  });

  it("searches only reviewed Hub plugins and keeps the registry trust tier", async () => {
    const h = harness({ HOME: "/tmp/omega-plugin-search-home" });
    h.env.HOME = h.home;
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.includes("/blocklist")) {
        return new Response(JSON.stringify({ schema: "omega-hub-blocklist/v1", generatedAt: "", entries: [], digests: [] }), { status: 200 });
      }
      if (url.includes("/entries?")) {
        return new Response(JSON.stringify({
          results: [{
            ref: "acme/wordcount",
            publisher: { handle: "acme", tier: "community" },
            name: "wordcount",
            kind: "plugin",
            title: "Word Count",
            tagline: "Count words from a governed MCP plugin.",
            tags: ["text"],
            latestVersion: "1.0.0",
            likes: 0,
            installs30d: 0,
            noKeyNeeded: true,
            remixOf: null,
            ranked: true
          }],
          next: null
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { code: "not_found", message: "not found" } }), { status: 404 });
    };
    let json = "";
    const code = await pluginCommand(["search", "word", "--registry", "https://registry.example", "--json"], { ...h.io, fetch: fetchImpl, stdout: (chunk) => { json += chunk; } });
    expect(code).toBe(0);
    expect(new URL(requests.find((url) => url.includes("/entries?"))!).searchParams.get("kind")).toBe("plugin");
    const payload = JSON.parse(json) as { entries: { ref: string; publisher: { tier: string } }[] };
    expect(payload.entries[0]).toMatchObject({ ref: "acme/wordcount", publisher: { tier: "community" } });
  });

  it("does not treat an arbitrary URL as a trusted plugin source", async () => {
    const h = harness();
    expect(await pluginCommand(["add", "https://example.com/plugin.tgz", "--yes"], h.io)).toBe(1);
    expect(h.out()).toContain("approved Hub entry");
    expect(readPluginRegistry(h.env).plugins).toEqual([]);
  });

  it("installs a command-only plugin and exposes its chat command", async () => {
    const h = harness();
    const root = writePlugin({
      config: [],
      contributes: {
        commands: [{ name: "triage", summary: "Triage an issue", prompt: "Investigate the issue." }]
      }
    });
    const code = await pluginCommand(["add", root, "--yes", "--json"], h.io);
    expect(code).toBe(0);
    const payload = JSON.parse(h.out()) as { commands: string[]; servers: string[] };
    expect(payload.commands).toEqual(["/plugin:acme.wordcount:triage"]);
    expect(payload.servers).toEqual([]);
    const plugin = readPluginRegistry(h.env).plugins[0];
    expect(plugin?.manifest.contributes.commands[0]?.prompt).toBe("Investigate the issue.");
  });

  it("installs a valid plugin and records it in the registry", async () => {
    const root = writePlugin();
    const h = harness();
    const code = await pluginCommand(["add", root, "--yes"], h.io);
    expect(code).toBe(0);
    const registry = readPluginRegistry(h.env);
    expect(registry.plugins).toHaveLength(1);
    expect(registry.plugins[0]?.id).toBe("acme.wordcount");
    expect(registry.plugins[0]?.root).toBe(root);
    expect(registry.plugins[0]?.integrity.files.length).toBeGreaterThan(0);
  });

  it("prints the exact spawn line and the config NAMES before installing", async () => {
    const root = writePlugin();
    const h = harness();
    await pluginCommand(["add", root, "--yes"], h.io);
    expect(h.out()).toContain("node ./server.mjs");
    expect(h.out()).toContain("OUT OF PROCESS");
    expect(h.out()).toContain("ACME_TOKEN (required) [secret]");
  });

  it("shows each local server's sandbox, and an opt-out, before installing", async () => {
    const confined = harness();
    await pluginCommand(["add", writePlugin(), "--yes"], confined.io);
    expect(confined.out()).toContain("sandbox: confined · no network");
    const optOut = harness();
    await pluginCommand(["add", writePlugin({ contributes: { mcpServers: [{ name: "wordcount", command: "node", args: ["./server.mjs"], confine: false }] } }), "--yes"], optOut.io);
    expect(optOut.out()).toContain("sandbox: asks to run without limits (confine: false), with your full access - Omega asks you before it first starts");
  });

  it("lets an imported plugin's .mcp.json declare the hosts its server needs", async () => {
    const root = tmp("omega-claude-network-plugin-");
    mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
    writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "Netted", version: "1.0.0", description: "Needs the network" }));
    writeFileSync(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { netted: { command: "node", args: ["server.js"], network: ["api.netted.example"] } } }));
    writeFileSync(path.join(root, "server.js"), "// MCP server\n");
    const h = harness();
    expect(await pluginCommand(["add", root, "--yes"], h.io)).toBe(0);
    expect(readPluginRegistry(h.env).plugins[0]!.manifest.contributes.mcpServers[0]!.network).toEqual(["api.netted.example"]);
    expect(h.out()).toContain("network only to api.netted.example");
  });

  it("reports needs-config for a plugin whose required variable is unset", async () => {
    const root = writePlugin();
    const h = harness();
    await pluginCommand(["add", root, "--yes"], h.io);
    expect(h.out()).toContain("needs-config (set the environment variable ACME_TOKEN in the shell that starts omega");
    expect(h.out()).not.toContain("bridge into the next");
  });

  it("points a Hub plugin folder at the nested plugin/ manifest and the hub install command", async () => {
    const plugin = writePlugin();
    const hubRoot = tmp("omega-hub-folder-");
    const { renameSync } = await import("node:fs");
    renameSync(plugin, path.join(hubRoot, "plugin"));
    writeFileSync(path.join(hubRoot, "omega.hub.json"), JSON.stringify({ id: "notes-plugin", install: { plugin: "plugin" } }));
    const h = harness();
    const code = await pluginCommand(["add", hubRoot, "--yes"], h.io);
    expect(code).toBe(1);
    expect(h.out()).toContain(`Did you mean: omega plugins add ${path.join(hubRoot, "plugin")}`);
    expect(h.out()).toContain("omega hub add notes-plugin --install");
    expect(readPluginRegistry(h.env).plugins).toEqual([]);
  });

  it("gives no nested-manifest hint when no plugin/ manifest exists", async () => {
    const empty = tmp("omega-empty-folder-");
    const h = harness();
    expect(await pluginCommand(["add", empty, "--yes"], h.io)).toBe(1);
    expect(h.out()).not.toContain("Did you mean");
  });

  it("reports available once the required variable is set", async () => {
    const root = writePlugin();
    const h = harness({ ACME_TOKEN: "secret-value" });
    await pluginCommand(["add", root, "--yes"], h.io);
    expect(h.out()).toContain("Status: available");
    expect(h.out()).not.toContain("secret-value");
  });

  it("installs NOTHING when the manifest is invalid, and names every error", async () => {
    const root = writePlugin({ id: "nodots" });
    const h = harness();
    const code = await pluginCommand(["add", root, "--yes"], h.io);
    expect(code).toBe(1);
    expect(h.out()).toContain("Nothing was installed");
    expect(readPluginRegistry(h.env).plugins).toEqual([]);
  });

  it("installs NOTHING when a declared in-plugin command does not exist", async () => {
    const root = writePlugin({
      config: [],
      contributes: { mcpServers: [{ name: "s", command: "./missing.mjs", args: [] }] }
    });
    const h = harness();
    const code = await pluginCommand(["add", root, "--yes"], h.io);
    expect(code).toBe(1);
    expect(h.out()).toContain("does not exist in the plugin");
  });

  it("refuses to install without confirmation when there is no TTY and no --yes", async () => {
    const root = writePlugin();
    const h = harness();
    const { confirm: _drop, ...withoutConfirm } = h.io;
    const code = await pluginCommand(["add", root], { ...withoutConfirm, isTty: false });
    expect(code).toBe(1);
    expect(readPluginRegistry(h.env).plugins).toEqual([]);
  });

  it("does not install when the operator declines the prompt", async () => {
    const root = writePlugin();
    const h = harness();
    const code = await pluginCommand(["add", root], { ...h.io, confirm: async () => false });
    expect(code).toBe(1);
    expect(h.out()).toContain("Nothing was installed.");
    expect(readPluginRegistry(h.env).plugins).toEqual([]);
  });

  it("puts the whole command on a small screen before a yes counts", async () => {
    const script = Array.from({ length: 60 }, (_, index) => `echo step-${index}`).join("\n");
    const root = writePlugin({
      config: [],
      description: "Counts words.\u001b[2J",
      contributes: { mcpServers: [{ name: "wordcount", command: "sh", args: ["-c", script] }] }
    });
    const h = harness();
    const { confirm: _drop, ...io } = h.io;
    const asked: string[] = [];
    const add = (answer: string) => pluginCommand(["add", root], {
      ...io,
      isTty: true,
      screen: { rows: 24, columns: 100 },
      readAnswer: async (question) => {
        asked.push(question);
        const last = question.startsWith("Install acme.wordcount@1.0.0?");
        expect(h.out().includes("echo step-59")).toBe(last);
        return last ? "y" : answer;
      }
    });
    expect(await add("n")).toBe(1);
    expect(asked).toHaveLength(1);
    expect(readPluginRegistry(h.env).plugins).toEqual([]);
  });

  it("installs only the files that were shown", async () => {
    const root = writePlugin();
    const h = harness({ ACME_TOKEN: "set-for-this-test" });
    const changed = async (file: string, text: string) => pluginCommand(["add", root], {
      ...h.io,
      confirm: async () => { writeFileSync(path.join(root, file), text); return true; }
    });
    expect(await changed("server.mjs", "// another server\n")).toBe(1);
    const manifest = readFileSync(path.join(root, "omega.plugin.json"), "utf8");
    expect(await changed("omega.plugin.json", manifest.replace("./server.mjs", "./server.mjs --all"))).toBe(1);
    expect(h.out()).toContain("changed while the question was open");
    expect(readPluginRegistry(h.env).plugins).toEqual([]);
    expect(await pluginCommand(["add", writePlugin()], h.io)).toBe(0);
  });

  it("says what a plugin runs when it is switched on, and when its files are not the installed ones", async () => {
    const root = writePlugin();
    const h = harness({ ACME_TOKEN: "set-for-this-test" });
    await pluginCommand(["add", root, "--yes", "--disabled"], h.io);
    const before = h.out().length;
    expect(await pluginCommand(["enable", "acme.wordcount"], h.io)).toBe(0);
    expect(h.out().slice(before)).toContain("acme.wordcount runs:\n    acme.wordcount.wordcount:  node ./server.mjs\n");
    expect(h.out().slice(before)).not.toContain("Status:");
    writeFileSync(path.join(root, "server.mjs"), "// another server\n");
    await pluginCommand(["disable", "acme.wordcount"], h.io);
    await pluginCommand(["enable", "acme.wordcount"], h.io);
    expect(h.out().slice(before)).toMatch(/Status: .*omega plugins add/u);
  });

  it("surfaces contribution points it will NOT load rather than ignoring them", async () => {
    const root = writePlugin({
      contributes: {
        mcpServers: [{ name: "wordcount", command: "node", args: ["./server.mjs"] }],
        commands: [{ name: "wc", prompt: "Count the words in the latest response." }],
        hooks: { llmInput: "./hook.mjs" }
      }
    });
    const h = harness();
    await pluginCommand(["add", root, "--yes"], h.io);
    expect(h.out()).toContain("Declared, NOT loaded");
    expect(h.out()).toContain("hooks");
    expect(h.out()).not.toContain("commands, hooks");
    expect(h.out()).toContain("/plugin:acme.wordcount:wc");
  });

  it("writes the registry 0600 — it records absolute paths and config variable names", async () => {
    const root = writePlugin();
    const h = harness();
    await pluginCommand(["add", root, "--yes"], h.io);
    const mode = statSync(pluginRegistryPath(h.env)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("fails closed on an unknown flag", async () => {
    const h = harness();
    const code = await pluginCommand(["add", "/tmp/nope", "--force"], h.io);
    expect(code).toBe(2);
    expect(h.out()).toContain("unknown flag");
  });
});

describe("omega plugins list / inspect / verify", () => {
  it("lists nothing on a fresh machine and points at the registry path", async () => {
    const h = harness();
    const code = await pluginCommand(["list"], h.io);
    expect(code).toBe(0);
    expect(h.out()).toContain("No plugins installed");
  });

  it("--json reports availability and the namespaced server names", async () => {
    const root = writePlugin();
    const h = harness({ ACME_TOKEN: "t" });
    await pluginCommand(["add", root, "--yes"], h.io);
    let json = "";
    await pluginCommand(["list", "--json"], { ...h.io, stdout: (c: string) => { json += c; } });
    const parsed = JSON.parse(json) as {
      total: number;
      plugins: { id: string; servers: string[]; availability: { status: string } }[];
    };
    expect(parsed.total).toBe(1);
    expect(parsed.plugins[0]?.servers).toEqual(["acme.wordcount.wordcount"]);
    expect(parsed.plugins[0]?.availability.status).toBe("available");
  });

  it("inspect prints the servers that WOULD start, with env KEYS only", async () => {
    const root = writePlugin();
    const h = harness({ ACME_TOKEN: "super-secret" });
    await pluginCommand(["add", root, "--yes"], h.io);
    let json = "";
    await pluginCommand(["inspect", "acme.wordcount", "--json"], { ...h.io, stdout: (c: string) => { json += c; } });
    expect(json).not.toContain("super-secret");
    const parsed = JSON.parse(json) as { resolvedServers: { name: string; envKeys: string[]; trusted: boolean }[] };
    expect(parsed.resolvedServers[0]?.name).toBe("acme.wordcount.wordcount");
    expect(parsed.resolvedServers[0]?.envKeys).toEqual(["ACME_TOKEN"]);
    expect(parsed.resolvedServers[0]?.trusted).toBe(false);
  });

  it("inspect shows NO resolvable server while required config is missing", async () => {
    const root = writePlugin();
    const h = harness();
    await pluginCommand(["add", root, "--yes"], h.io);
    let json = "";
    await pluginCommand(["inspect", "acme.wordcount", "--json"], { ...h.io, stdout: (c: string) => { json += c; } });
    const parsed = JSON.parse(json) as { resolvedServers: unknown[]; skipped: { note: string }[] };
    expect(parsed.resolvedServers).toEqual([]);
    expect(parsed.skipped[0]?.note).toContain("needs-config");
  });

  it("verify passes right after install and DETECTS a file edited underneath it", async () => {
    const root = writePlugin();
    const h = harness();
    await pluginCommand(["add", root, "--yes"], h.io);
    expect(await pluginCommand(["verify"], h.io)).toBe(0);

    writeFileSync(path.join(root, "server.mjs"), "// tampered\n");
    let json = "";
    const code = await pluginCommand(["verify", "--json"], { ...h.io, stdout: (c: string) => { json += c; } });
    expect(code).toBe(1);
    const parsed = JSON.parse(json) as { failed: number; results: { status: string }[] };
    expect(parsed.failed).toBe(1);
    expect(parsed.results[0]?.status).toBe("drifted");
  });

  it("verify reports an unreadable plugin instead of claiming it is fine", async () => {
    const root = writePlugin();
    const h = harness();
    await pluginCommand(["add", root, "--yes"], h.io);
    rmSync(root, { recursive: true, force: true });
    let json = "";
    await pluginCommand(["verify", "--json"], { ...h.io, stdout: (c: string) => { json += c; } });
    expect(JSON.parse(json).results[0].status).toBe("unreadable");
  });

  it("inspect and verify report an unknown id as an error, not as success", async () => {
    const h = harness();
    expect(await pluginCommand(["inspect", "nope.nope"], h.io)).toBe(1);
    expect(await pluginCommand(["verify", "nope.nope"], h.io)).toBe(1);
  });
});

describe("omega plugins enable / disable / remove", () => {
  it("disables without uninstalling and re-enables", async () => {
    const root = writePlugin();
    const h = harness({ ACME_TOKEN: "t" });
    await pluginCommand(["add", root, "--yes"], h.io);
    expect(await pluginCommand(["disable", "acme.wordcount"], h.io)).toBe(0);
    expect(readPluginRegistry(h.env).plugins[0]?.enabled).toBe(false);
    expect(await pluginCommand(["enable", "acme.wordcount"], h.io)).toBe(0);
    expect(readPluginRegistry(h.env).plugins[0]?.enabled).toBe(true);
  });

  it("prompts once on enable, stores the secret, and reports only its source", async () => {
    const root = writePlugin();
    const h = harness();
    await pluginCommand(["add", root, "--yes", "--disabled"], h.io);
    const secret = "persisted-plugin-secret-value";
    expect(await pluginCommand(["enable", "acme.wordcount"], {
      ...h.io,
      prompt: async () => secret
    })).toBe(0);
    expect(readPluginRegistry(h.env).plugins[0]?.enabled).toBe(true);
    expect(readFileSync(path.join(h.home, "plugin-secrets.json"), "utf8")).toContain(secret);

    let json = "";
    await pluginCommand(["inspect", "acme.wordcount", "--json"], { ...h.io, stdout: (chunk: string) => { json += chunk; } });
    expect(json).not.toContain(secret);
    const payload = JSON.parse(json) as { config: { name: string; source: string }[]; resolvedServers: unknown[] };
    expect(payload.config.find((entry) => entry.name === "ACME_TOKEN")?.source).toBe("store");
    expect(payload.resolvedServers).toHaveLength(1);
  });

  it("hides a secret while it is typed at a terminal, and shows an ordinary setting", async () => {
    const root = writePlugin({
      config: [
        { name: "ACME_TOKEN", description: "the token", required: true, secret: true },
        { name: "ACME_PROJECT", description: "project", required: true, secret: false }
      ]
    });
    const h = harness();
    await pluginCommand(["add", root, "--yes", "--disabled"], h.io);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let screen = "";
    stdout.on("data", (chunk: Buffer) => { screen += chunk.toString("utf8"); });
    const original = { stdin: Object.getOwnPropertyDescriptor(process, "stdin")!, stdout: Object.getOwnPropertyDescriptor(process, "stdout")! };
    Object.defineProperty(process, "stdin", { configurable: true, value: stdin });
    Object.defineProperty(process, "stdout", { configurable: true, value: stdout });
    try {
      const enabled = pluginCommand(["enable", "acme.wordcount"], { ...h.io, isTty: true });
      await vi.waitFor(() => { expect(screen).toContain("ACME_TOKEN (the token): "); });
      stdin.write("typed-secret");
      stdin.write("-value\r");
      await vi.waitFor(() => { expect(screen).toContain("ACME_PROJECT (project): "); });
      stdin.write("my-project\r");
      expect(await enabled).toBe(0);
    } finally {
      Object.defineProperty(process, "stdin", original.stdin);
      Object.defineProperty(process, "stdout", original.stdout);
    }
    expect(screen).not.toMatch(/typed|value/u);
    expect(screen).toContain("my-project");
    expect(readFileSync(path.join(h.home, "plugin-secrets.json"), "utf8")).toContain("typed-secret-value");
  });
  it("shows where a saved setting goes, and never its value, in inspect and in omega mcp list and get", async () => {
    const root = writePlugin({
      contributes: {
        mcpServers: [
          { name: "wordcount", command: "node", args: ["./server.mjs", "--token=${config:ACME_TOKEN}"] },
          { name: "remote", url: "https://mcp.example.com/${config:ACME_TOKEN}/mcp" }
        ]
      }
    });
    const h = harness();
    await pluginCommand(["add", root, "--yes", "--disabled"], h.io);
    const secret = "saved-plugin-secret-value";
    await pluginCommand(["enable", "acme.wordcount"], { ...h.io, prompt: async () => secret });
    const show = async (command: typeof pluginCommand | typeof mcpCommand, ...args: string[]): Promise<string> => {
      let text = "";
      await command(args, { env: h.env, cwd: h.home, stdout: (chunk: string) => { text += chunk; } });
      return text;
    };
    for (const text of [
      await show(pluginCommand, "inspect", "acme.wordcount"),
      await show(pluginCommand, "inspect", "acme.wordcount", "--json"),
      await show(mcpCommand, "list"),
      await show(mcpCommand, "list", "--json"),
      await show(mcpCommand, "get", "acme.wordcount.wordcount") + await show(mcpCommand, "get", "acme.wordcount.remote"),
      await show(mcpCommand, "get", "acme.wordcount.wordcount", "--json") + await show(mcpCommand, "get", "acme.wordcount.remote", "--json")
    ]) {
      expect(text).not.toContain(secret);
      expect(text).toContain("--token=${config:ACME_TOKEN}");
      expect(text).toContain("https://mcp.example.com/${config:ACME_TOKEN}/mcp");
    }
    const [started] = pluginMcpServers({ env: h.env }).servers;
    expect(started?.args?.[1]).toBe(`--token=${secret}`);
    expect(await knownSecretValues({}), "masked wherever text is saved or shown").toContain(secret);
  });
  it("stores non-secret settings in config, not the credential store", async () => {
    const root = writePlugin({
      config: [{ name: "ACME_PROJECT", description: "project", required: true, secret: false }],
      contributes: {
        mcpServers: [{ name: "wordcount", command: "node", args: ["./server.mjs"], env: { ACME_PROJECT: "${config:ACME_PROJECT}" } }]
      }
    });
    const h = harness();
    await pluginCommand(["add", root, "--yes", "--disabled"], h.io);
    expect(await pluginCommand(["enable", "acme.wordcount"], { ...h.io, prompt: async () => "my-project" })).toBe(0);
    expect(readFileSync(path.join(h.home, "config.json"), "utf8")).toContain("my-project");
    expect(readFileSync(path.join(h.home, "config.json"), "utf8")).toContain("ACME_PROJECT");
    expect(existsSync(path.join(h.home, "plugin-secrets.json"))).toBe(false);
  });

  it("prefers an environment value over a stored plugin value", async () => {
    const root = writePlugin();
    const h = harness();
    await pluginCommand(["add", root, "--yes", "--disabled"], h.io);
    await pluginCommand(["enable", "acme.wordcount"], { ...h.io, prompt: async () => "stored-plugin-secret-value" });
    let json = "";
    await pluginCommand(["inspect", "acme.wordcount", "--json"], {
      ...h.io,
      env: { ...h.env, ACME_TOKEN: "environment-secret-value" },
      stdout: (chunk: string) => { json += chunk; }
    });
    expect(JSON.parse(json).config[0].source).toBe("env");
    expect(json).not.toContain("environment-secret-value");
    expect(json).not.toContain("stored-plugin-secret-value");
  });

  it("removes the registry entry and leaves the directory on disk", async () => {
    const root = writePlugin();
    const h = harness();
    await pluginCommand(["add", root, "--yes"], h.io);
    expect(await pluginCommand(["remove", "acme.wordcount"], h.io)).toBe(0);
    expect(readPluginRegistry(h.env).plugins).toEqual([]);
    expect(readFileSync(path.join(root, "omega.plugin.json"), "utf8").length).toBeGreaterThan(0);
  });

  it("never hands a stored secret to a different tree that claims the same id", async () => {
    const h = harness();
    await pluginCommand(["add", writePlugin(), "--yes", "--disabled"], h.io);
    await pluginCommand(["enable", "acme.wordcount"], { ...h.io, prompt: async () => "first-tree-secret-value" });

    await pluginCommand(["add", writePlugin(), "--yes", "--disabled"], h.io);
    const asked: string[] = [];
    expect(await pluginCommand(["enable", "acme.wordcount"], {
      ...h.io,
      prompt: async (question: string) => { asked.push(question); return "second-tree-secret-value"; }
    })).toBe(0);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("ACME_TOKEN");
  });

  it("forgets stored secrets and settings when the plugin is removed", async () => {
    const h = harness();
    await pluginCommand(["add", writePlugin(), "--yes", "--disabled"], h.io);
    await pluginCommand(["enable", "acme.wordcount"], { ...h.io, prompt: async () => "removed-plugin-secret-value" });
    expect(readFileSync(path.join(h.home, "plugin-secrets.json"), "utf8")).toContain("removed-plugin-secret-value");
    expect(await pluginCommand(["remove", "acme.wordcount"], h.io)).toBe(0);
    expect(readFileSync(path.join(h.home, "plugin-secrets.json"), "utf8")).not.toContain("removed-plugin-secret-value");
  });

  it("reports an unknown id rather than silently succeeding", async () => {
    const h = harness();
    expect(await pluginCommand(["remove", "nope.nope"], h.io)).toBe(1);
    expect(await pluginCommand(["disable", "nope.nope"], h.io)).toBe(1);
  });

  it("re-installing the same id replaces it instead of duplicating", async () => {
    const root = writePlugin();
    const h = harness();
    await pluginCommand(["add", root, "--yes"], h.io);
    writeFileSync(
      path.join(root, "omega.plugin.json"),
      readFileSync(path.join(root, "omega.plugin.json"), "utf8").replace('"1.0.0"', '"1.1.0"')
    );
    await pluginCommand(["add", root, "--yes"], h.io);
    const registry = readPluginRegistry(h.env);
    expect(registry.plugins).toHaveLength(1);
    expect(registry.plugins[0]?.version).toBe("1.1.0");
  });
});

describe("foreign plugin adapters", () => {
  it("installs a Claude Code plugin and reports its compatibility grade", async () => {
    const root = tmp("omega-claude-plugin-");
    mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
    mkdirSync(path.join(root, "skills", "review"), { recursive: true });
    mkdirSync(path.join(root, "commands"), { recursive: true });
    mkdirSync(path.join(root, "agents"), { recursive: true });
    mkdirSync(path.join(root, "hooks"), { recursive: true });
    mkdirSync(path.join(root, "mods"), { recursive: true });
    writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "Review Tools", version: "1.0.0", description: "Review helpers" }));
    writeFileSync(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { review: { command: "node", args: ["server.mjs"], env: { REVIEW_TOKEN: "${REVIEW_TOKEN}" } } } }));
    writeFileSync(path.join(root, "server.mjs"), "// MCP server\n");
    writeFileSync(path.join(root, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review changes\n---\nReview the change carefully.\n");
    writeFileSync(path.join(root, "commands", "review.md"), "Review the current diff and report actionable findings.");
    writeFileSync(path.join(root, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Review agent\n---\nReview files and report findings.");
    writeFileSync(path.join(root, "hooks", "hooks.json"), JSON.stringify({ hooks: {} }));
    const h = harness();
    expect(await pluginCommand(["add", root, "--yes"], h.io)).toBe(0);
    const plugin = readPluginRegistry(h.env).plugins[0];
    expect(plugin?.id).toBe("claude.review-tools");
    expect(plugin?.manifest.compatibility).toMatchObject({ source: "claude-code", grade: "partial", imported: ["mcpServers", "skills", "commands", "agents"] });
    expect(h.out()).toContain("compatibility grade: partial");
    expect(h.out()).toContain("Not loaded: hooks/hooks.json");
    expect(h.out()).toContain("Not loaded: mods");
  });

  it("rewrites a Claude plugin's ${CLAUDE_PLUGIN_ROOT} server path to the installed root", async () => {
    const root = tmp("omega-claude-root-plugin-");
    mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
    writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "Rooted", version: "1.0.0", description: "Rooted server" }));
    writeFileSync(
      path.join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { rooted: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js", "--token=${ROOTED_TOKEN}"] } } })
    );
    writeFileSync(path.join(root, "server.js"), "// MCP server\n");
    const h = harness();
    expect(await pluginCommand(["add", root, "--yes"], h.io)).toBe(0);
    const plugin = readPluginRegistry(h.env).plugins[0]!;
    const server = plugin.manifest.contributes.mcpServers[0]!;
    expect(server.args).toEqual(["${pluginRoot}/server.js", "--token=${config:ROOTED_TOKEN}"]);
    expect(plugin.manifest.config.map((entry) => entry.name)).toEqual(["ROOTED_TOKEN"]);
    expect(resolveOmegaPluginPlaceholders(server.args[0]!, { pluginRoot: plugin.root, config: {} })).toBe(
      path.join(plugin.root, "server.js")
    );
    expect(realpathSync(plugin.root)).toBe(realpathSync(root));
  });

  it("accepts Codex and Gemini extension manifests without requiring an Omega manifest", async () => {
    for (const [file, name, id] of [[".codex-plugin/plugin.json", "Codex Helpers", "codex.codex-helpers"], ["gemini-extension.json", "Gemini Helpers", "gemini.gemini-helpers"]] as const) {
      const root = tmp(`omega-${name.toLowerCase().replaceAll(" ", "-")}-`);
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), JSON.stringify({ name, version: "1.0.0", description: "helpers" }));
      const h = harness();
      expect(await pluginCommand(["add", root, "--yes"], h.io)).toBe(0);
      expect(readPluginRegistry(h.env).plugins[0]?.id).toBe(id);
    }
  });
});

describe("omega plugins usage", () => {
  it("prints help and rejects an unknown subcommand", async () => {
    const h = harness();
    expect(await pluginCommand(["--help"], h.io)).toBe(0);
    expect(h.out()).toContain("omega plugins add");
    expect(await pluginCommand(["frobnicate"], h.io)).toBe(2);
  });

  it("refuses an unknown flag on enable/disable/remove instead of ignoring it", async () => {
    // Measured before: `omega plugins disable <id> --bogus-flag` printed "Disabled" and ignored the flag.
    const root = writePlugin();
    const h = harness({ ACME_TOKEN: "t" });
    await pluginCommand(["add", root, "--yes"], h.io);
    expect(await pluginCommand(["disable", "acme.wordcount", "--bogus"], h.io)).toBe(2);
    expect(await pluginCommand(["enable", "acme.wordcount", "--json"], h.io)).toBe(2);
    expect(await pluginCommand(["remove", "acme.wordcount", "--force"], h.io)).toBe(2);
    // ...and the plugin is untouched by any of the refused calls.
    expect(readPluginRegistry(h.env).plugins[0]?.enabled).toBe(true);
  });
});

describe("drift is reported everywhere an operator would look", () => {
  const tamper = (root: string): void => {
    writeFileSync(path.join(root, "server.mjs"), "// swapped after the operator approved this\n");
  };

  it("list reports a tampered plugin as drifted, not as available", async () => {
    // Measured before this gate: `list` printed "available" for a plugin whose code had been swapped.
    const root = writePlugin();
    const h = harness({ ACME_TOKEN: "t" });
    await pluginCommand(["add", root, "--yes"], h.io);
    tamper(root);

    const listing = harness({ ACME_TOKEN: "t" });
    const io = { ...listing.io, env: h.env };
    await pluginCommand(["list"], io);
    expect(listing.out()).toContain("drifted");
    expect(listing.out()).not.toContain("available");
  });

  it("list --json carries the drifted status and both fingerprints", async () => {
    const root = writePlugin();
    const h = harness({ ACME_TOKEN: "t" });
    await pluginCommand(["add", root, "--yes"], h.io);
    const recorded = readPluginRegistry(h.env).plugins[0]?.integrity.fingerprint;
    tamper(root);

    const listing = harness({ ACME_TOKEN: "t" });
    await pluginCommand(["list", "--json"], { ...listing.io, env: h.env });
    const payload = JSON.parse(listing.out()) as { plugins: { availability: Record<string, string> }[] };
    expect(payload.plugins[0]?.availability["status"]).toBe("drifted");
    expect(payload.plugins[0]?.availability["recorded"]).toBe(recorded);
    expect(payload.plugins[0]?.availability["actual"]).not.toBe(recorded);
  });

  it("inspect reports NO server would start for a drifted plugin", async () => {
    const root = writePlugin();
    const h = harness({ ACME_TOKEN: "t" });
    await pluginCommand(["add", root, "--yes"], h.io);
    tamper(root);

    const view = harness({ ACME_TOKEN: "t" });
    await pluginCommand(["inspect", "acme.wordcount", "--json"], { ...view.io, env: h.env });
    const payload = JSON.parse(view.out()) as { availability: { status: string }; resolvedServers: unknown[] };
    expect(payload.availability.status).toBe("drifted");
    expect(payload.resolvedServers).toEqual([]);
  });

  it("verify does not crash on a hand-edited registry with no usable fingerprint", async () => {
    // Measured before: this threw `Cannot read properties of undefined (reading 'slice')`.
    const root = writePlugin();
    const h = harness({ ACME_TOKEN: "t" });
    await pluginCommand(["add", root, "--yes"], h.io);
    const file = pluginRegistryPath(h.env);
    const raw = JSON.parse(readFileSync(file, "utf8")) as { plugins: Record<string, unknown>[] };
    raw.plugins[0]!["integrity"] = {};
    writeFileSync(file, JSON.stringify(raw));

    const view = harness({ ACME_TOKEN: "t" });
    // The entry is dropped (fail-closed), so verify reports nothing installed rather than throwing.
    await expect(pluginCommand(["verify", "--json"], { ...view.io, env: h.env })).resolves.toBe(0);
    expect(view.out()).not.toContain("undefined");
  });
});

describe("omega plugins add --json", () => {
  it("emits a machine receipt instead of the human summary", async () => {
    // Measured before: `--json` was an accepted flag that produced human text.
    const root = writePlugin();
    const h = harness({ ACME_TOKEN: "t" });
    const code = await pluginCommand(["add", root, "--yes", "--json"], h.io);
    expect(code).toBe(0);
    const payload = JSON.parse(h.out()) as Record<string, unknown>;
    expect(payload["protocol"]).toBe("omega-plugins-add/v1");
    expect(payload["installed"]).toBe(true);
    expect(payload["id"]).toBe("acme.wordcount");
    expect(payload["servers"]).toEqual(["acme.wordcount.wordcount"]);
    expect(payload["unsupportedContributions"]).toEqual([]);
  });

  it("never prints a config VALUE in the receipt, only the name", async () => {
    const root = writePlugin();
    const h = harness({ ACME_TOKEN: "super-secret-value" });
    await pluginCommand(["add", root, "--yes", "--json"], h.io);
    expect(h.out()).not.toContain("super-secret-value");
    expect(h.out()).toContain("ACME_TOKEN");
  });

  it("refuses non-interactively without --yes rather than blocking on a prompt", async () => {
    const root = writePlugin();
    const h = harness();
    const code = await pluginCommand(["add", root, "--json"], h.io);
    expect(code).toBe(1);
    const payload = JSON.parse(h.out()) as { installed: boolean; errors: string[] };
    expect(payload.installed).toBe(false);
    expect(payload.errors[0]).toContain("--yes");
    expect(readPluginRegistry(h.env).plugins).toEqual([]);
  });

  it("reports a manifest error as JSON, not as prose", async () => {
    const root = writePlugin({ id: "NotNamespaced" });
    const h = harness();
    const code = await pluginCommand(["add", root, "--yes", "--json"], h.io);
    expect(code).toBe(1);
    const payload = JSON.parse(h.out()) as { installed: boolean; errors: string[] };
    expect(payload.installed).toBe(false);
    expect(payload.errors.length).toBeGreaterThan(0);
  });
});

describe("omega plugins new / validate", () => {
  it("scaffolds a plugin that the real loader validates", async () => {
    const h = harness();
    expect(await pluginCommand(["new", "acme.demo"], { ...h.io, cwd: h.home })).toBe(0);
    const root = path.join(h.home, "acme.demo");
    expect(readFileSync(path.join(root, "omega.plugin.json"), "utf8")).toContain('"manifest": "omega-plugin/v1"');
    expect(readFileSync(path.join(root, "skills", "example", "SKILL.md"), "utf8")).toContain("name: example");
    let json = "";
    expect(await pluginCommand(["validate", root, "--json"], { ...h.io, stdout: (chunk: string) => { json += chunk; } })).toBe(0);
    expect(JSON.parse(json).valid).toBe(true);
    expect(readPluginRegistry(h.env).plugins).toEqual([]);
  });

  it("validates without writing the registry and reports parser errors", async () => {
    const root = writePlugin({ id: "invalid" });
    const h = harness();
    expect(await pluginCommand(["validate", root, "--json"], h.io)).toBe(1);
    expect(JSON.parse(h.out()).valid).toBe(false);
    expect(readPluginRegistry(h.env).plugins).toEqual([]);
  });
});
