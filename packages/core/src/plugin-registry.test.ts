import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  OMEGA_PLUGIN_MANIFEST_PROTOCOL,
  omegaPluginIntegrity,
  parseOmegaPluginManifest,
  type OmegaPluginManifest
} from "./plugin-manifest.js";
import {
  OMEGA_PLUGIN_REGISTRY_PROTOCOL,
  describeOmegaPluginAvailability,
  parseOmegaPluginRegistry,
  removeOmegaPlugin,
  resolveOmegaPluginAvailability,
  resolveOmegaPluginCommands,
  resolveOmegaPluginMcpServers,
  setOmegaPluginEnabled,
  upsertOmegaPlugin,
  type InstalledOmegaPlugin
} from "./plugin-registry.js";

function manifestOf(overrides: Record<string, unknown> = {}): OmegaPluginManifest {
  const parsed = parseOmegaPluginManifest({
    manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
    id: "acme.wordcount",
    name: "Word Count",
    version: "1.0.0",
    description: "Counts words.",
    engines: { omega: ">=0.0.1" },
    config: [{ name: "ACME_TOKEN", description: "token", required: true, secret: true }],
    contributes: {
      mcpServers: [
        {
          name: "wordcount",
          command: "node",
          args: ["./server.mjs"],
          env: { ACME_TOKEN: "${config:ACME_TOKEN}", ROOT: "${pluginRoot}" }
        }
      ]
    },
    ...overrides
  });
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.manifest;
}

function installed(overrides: Partial<InstalledOmegaPlugin> = {}): InstalledOmegaPlugin {
  const manifest = overrides.manifest ?? manifestOf();
  return {
    id: manifest.id,
    version: manifest.version,
    root: "/plugins/acme-wordcount",
    enabled: true,
    installedAt: "2026-07-28T00:00:00.000Z",
    source: { kind: "local", path: "/plugins/acme-wordcount" },
    manifest,
    integrity: omegaPluginIntegrity(manifest, []),
    ...overrides
  };
}

const resolveOptions = {
  omegaVersion: "0.0.1",
  joinPath: (root: string, relative: string) => path.resolve(root, relative)
};

describe("resolveOmegaPluginAvailability", () => {
  it("is available when enabled, engine-compatible and fully configured", () => {
    const availability = resolveOmegaPluginAvailability(installed(), { ...resolveOptions, env: { ACME_TOKEN: "t" } });
    expect(availability.status).toBe("available");
  });

  it("reports needs-config with the missing NAMES when a required var is unset", () => {
    const availability = resolveOmegaPluginAvailability(installed(), { ...resolveOptions, env: {} });
    expect(availability).toEqual({ status: "needs-config", missing: ["ACME_TOKEN"] });
    expect(describeOmegaPluginAvailability(availability)).toBe(
      "needs-config (set the environment variable ACME_TOKEN in the shell that starts omega, e.g. ACME_TOKEN=<value> omega chat, or run omega plugins enable <id> to save them)"
    );
  });

  it("names every missing environment variable and shows how to set them together", () => {
    expect(describeOmegaPluginAvailability({ status: "needs-config", missing: ["A_TOKEN", "B_URL"] })).toBe(
      "needs-config (set the environment variables A_TOKEN, B_URL in the shell that starts omega, e.g. A_TOKEN=<value> B_URL=<value> omega chat, or run omega plugins enable <id> to save them)"
    );
  });

  it("treats a whitespace-only value as unset", () => {
    const availability = resolveOmegaPluginAvailability(installed(), { ...resolveOptions, env: { ACME_TOKEN: "   " } });
    expect(availability.status).toBe("needs-config");
  });

  it("uses persisted settings when the caller resolves them", () => {
    const availability = resolveOmegaPluginAvailability(installed(), {
      ...resolveOptions,
      env: {},
      configOf: () => ({ ACME_TOKEN: "stored" })
    });
    expect(availability.status).toBe("available");
  });

  it("ignores an OPTIONAL config var when computing availability", () => {
    const manifest = manifestOf({
      config: [{ name: "ACME_TOKEN", description: "token", required: false, secret: true }]
    });
    const availability = resolveOmegaPluginAvailability(installed({ manifest }), { ...resolveOptions, env: {} });
    expect(availability.status).toBe("available");
  });

  it("reports engine-mismatch for a plugin that needs a newer omega", () => {
    const manifest = manifestOf({ engines: { omega: ">=9.0.0" } });
    const availability = resolveOmegaPluginAvailability(installed({ manifest }), {
      ...resolveOptions,
      env: { ACME_TOKEN: "t" }
    });
    expect(availability).toEqual({ status: "engine-mismatch", required: ">=9.0.0", actual: "0.0.1" });
  });

  it("reports disabled ahead of every other reason", () => {
    const availability = resolveOmegaPluginAvailability(installed({ enabled: false }), { ...resolveOptions, env: {} });
    expect(availability.status).toBe("disabled");
  });
});

describe("integrity binds the install-time approval at load time", () => {
  const drifted = () => ({ status: "drifted" as const, recorded: "a".repeat(64), actual: "b".repeat(64) });

  it("reports a plugin whose files changed since approval as drifted, not available", () => {
    const availability = resolveOmegaPluginAvailability(installed(), {
      ...resolveOptions,
      env: { ACME_TOKEN: "t" },
      integrityOf: drifted
    });
    expect(availability.status).toBe("drifted");
  });

  it("answers drift BEFORE recoverable conditions so tampering is never reported as misconfiguration", () => {
    // Required config is ALSO unset here. A tampered plugin must not be described as merely needing config.
    const availability = resolveOmegaPluginAvailability(installed(), {
      ...resolveOptions,
      env: {},
      integrityOf: drifted
    });
    expect(availability.status).toBe("drifted");
  });

  it("still lets an operator's explicit disable win over drift", () => {
    const availability = resolveOmegaPluginAvailability(installed({ enabled: false }), {
      ...resolveOptions,
      env: { ACME_TOKEN: "t" },
      integrityOf: drifted
    });
    expect(availability.status).toBe("disabled");
  });

  it("treats an unreadable plugin tree as not-runnable rather than assuming it is fine", () => {
    const availability = resolveOmegaPluginAvailability(installed(), {
      ...resolveOptions,
      env: { ACME_TOKEN: "t" },
      integrityOf: () => ({ status: "unreadable", detail: "manifest disappeared" })
    });
    expect(availability).toEqual({ status: "unreadable", detail: "manifest disappeared" });
  });

  it("does NOT start a drifted plugin's server, and reports the reason", () => {
    const resolution = resolveOmegaPluginMcpServers([installed()], {
      ...resolveOptions,
      env: { ACME_TOKEN: "t" },
      integrityOf: drifted
    });
    expect(resolution.servers).toEqual([]);
    expect(resolution.skipped).toHaveLength(1);
    expect(resolution.skipped[0]?.note).toContain("drifted");
  });

  it("names the remedy and both fingerprints, without inventing a config value", () => {
    const described = describeOmegaPluginAvailability({
      status: "drifted",
      recorded: "9929dd183e19e467" + "0".repeat(48),
      actual: "08f559076d7f14d7" + "0".repeat(48)
    });
    expect(described).toContain("9929dd183e19e467");
    expect(described).toContain("08f559076d7f14d7");
    expect(described).toContain("omega plugins add");
  });

  it("leaves integrity unchecked when the caller supplies no checker, rather than silently claiming ok", () => {
    // A pure caller that cannot touch the filesystem must not be given a false assurance either way.
    const availability = resolveOmegaPluginAvailability(installed(), { ...resolveOptions, env: { ACME_TOKEN: "t" } });
    expect(availability.status).toBe("available");
  });
});

describe("resolveOmegaPluginMcpServers", () => {
  it("namespaces the server name, resolves placeholders and absolutizes relative args", () => {
    const resolution = resolveOmegaPluginMcpServers([installed()], { ...resolveOptions, env: { ACME_TOKEN: "secret" } });
    expect(resolution.skipped).toEqual([]);
    const server = resolution.servers[0];
    expect(server?.name).toBe("acme.wordcount.wordcount");
    expect(server?.command).toBe("node");
    expect(server?.args).toEqual([path.resolve("/plugins/acme-wordcount", "./server.mjs")]);
    expect(server?.env).toEqual({ ACME_TOKEN: "secret", ROOT: "/plugins/acme-wordcount" });
    expect(server?.trusted).toBe(false);
  });

  it("NEVER starts a plugin whose required config is missing, and says why", () => {
    const resolution = resolveOmegaPluginMcpServers([installed()], { ...resolveOptions, env: {} });
    expect(resolution.servers).toEqual([]);
    expect(resolution.skipped[0]?.reason).toEqual({
      kind: "unavailable",
      availability: { status: "needs-config", missing: ["ACME_TOKEN"] }
    });
  });

  it("starts with a persisted setting while keeping environment precedence to the caller", () => {
    const resolution = resolveOmegaPluginMcpServers([installed()], {
      ...resolveOptions,
      env: {},
      configOf: () => ({ ACME_TOKEN: "stored" })
    });
    expect(resolution.servers[0]?.env).toEqual({ ACME_TOKEN: "stored", ROOT: "/plugins/acme-wordcount" });
  });

  it("NEVER starts a disabled plugin", () => {
    const resolution = resolveOmegaPluginMcpServers([installed({ enabled: false })], {
      ...resolveOptions,
      env: { ACME_TOKEN: "t" }
    });
    expect(resolution.servers).toEqual([]);
    expect(resolution.skipped[0]?.note).toContain("disabled");
  });

  it("refuses to shadow an operator-configured server of the same name", () => {
    const resolution = resolveOmegaPluginMcpServers([installed()], {
      ...resolveOptions,
      env: { ACME_TOKEN: "t" },
      reservedServerNames: ["ACME.WORDCOUNT.WORDCOUNT"]
    });
    expect(resolution.servers).toEqual([]);
    expect(resolution.skipped[0]?.reason).toEqual({ kind: "name-collision", serverName: "acme.wordcount.wordcount" });
  });

  it("refuses to let a SECOND plugin claim a name the first already took", () => {
    const first = installed();
    const second = installed({ root: "/plugins/other", source: { kind: "local", path: "/plugins/other" } });
    const resolution = resolveOmegaPluginMcpServers([first, second], { ...resolveOptions, env: { ACME_TOKEN: "t" } });
    expect(resolution.servers).toHaveLength(1);
    expect(resolution.skipped[0]?.reason.kind).toBe("name-collision");
  });

  it("keeps a bare program name on PATH but absolutizes a relative command", () => {
    const manifest = manifestOf({
      config: [],
      contributes: { mcpServers: [{ name: "s", command: "./bin/serve", args: [] }] }
    });
    const resolution = resolveOmegaPluginMcpServers([installed({ manifest })], { ...resolveOptions, env: {} });
    expect(resolution.servers[0]?.command).toBe(path.resolve("/plugins/acme-wordcount", "./bin/serve"));
  });

  it("forwards a declared per-tool allowlist to the bridge", () => {
    const manifest = manifestOf({
      config: [],
      contributes: { mcpServers: [{ name: "s", command: "node", args: [], tools: ["count_words"] }] }
    });
    const resolution = resolveOmegaPluginMcpServers([installed({ manifest })], { ...resolveOptions, env: {} });
    expect(resolution.servers[0]?.enabledTools).toEqual(["count_words"]);
  });

  it("resolves a command-only plugin into a namespaced prompt command", () => {
    const manifest = manifestOf({
      config: [],
      contributes: {
        commands: [{ name: "triage", summary: "Triage issue", prompt: "Investigate this issue.", usage: "/plugin:acme.wordcount:triage <issue>" }]
      }
    });
    const resolution = resolveOmegaPluginCommands([installed({ manifest })], { ...resolveOptions, env: {} });
    expect(resolution.skipped).toEqual([]);
    expect(resolution.commands).toEqual([{
      pluginId: "acme.wordcount",
      name: "/plugin:acme.wordcount:triage",
      summary: "Triage issue",
      prompt: "Investigate this issue.",
      usage: "/plugin:acme.wordcount:triage <issue>"
    }]);
  });

  it("forwards the stdio sandbox declaration", () => {
    const manifest = manifestOf({
      config: [],
      contributes: { mcpServers: [{ name: "s", command: "node", args: [], network: ["api.example.com"], confine: false }] }
    });
    const resolution = resolveOmegaPluginMcpServers([installed({ manifest })], { ...resolveOptions, env: {} });
    expect(resolution.servers[0]?.network).toEqual(["api.example.com"]);
    expect(resolution.servers[0]?.confine).toBe(false);
  });
});

describe("parseOmegaPluginRegistry", () => {
  const parseManifest = (raw: unknown) => {
    const parsed = parseOmegaPluginManifest(raw);
    return parsed.ok ? parsed.manifest : undefined;
  };

  it("round-trips an installed plugin", () => {
    const registry = upsertOmegaPlugin({ protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL, plugins: [] }, installed());
    const reparsed = parseOmegaPluginRegistry(JSON.parse(JSON.stringify(registry)), parseManifest);
    expect(reparsed.plugins).toHaveLength(1);
    expect(reparsed.plugins[0]?.id).toBe("acme.wordcount");
  });

  it("drops an entry whose manifest no longer parses instead of loading it", () => {
    const registry = {
      protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL,
      plugins: [{ id: "x.y", root: "/r", integrity: {}, manifest: { manifest: "bogus" } }]
    };
    expect(parseOmegaPluginRegistry(registry, parseManifest).plugins).toEqual([]);
  });

  it("returns an EMPTY registry for corrupt or foreign content rather than throwing", () => {
    expect(parseOmegaPluginRegistry("nonsense", parseManifest).plugins).toEqual([]);
    expect(parseOmegaPluginRegistry({ protocol: "other/v1", plugins: [] }, parseManifest).plugins).toEqual([]);
    expect(parseOmegaPluginRegistry(null, parseManifest).plugins).toEqual([]);
  });

  it("drops an entry with no usable fingerprint instead of loading a plugin nobody approved", () => {
    // Reproduces a measured crash: a hand-edited `integrity: {}` reached `fingerprint.slice(...)` and
    // threw `Cannot find properties of undefined`. Fail closed: we cannot know what was approved.
    const registry = upsertOmegaPlugin({ protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL, plugins: [] }, installed());
    const raw = JSON.parse(JSON.stringify(registry)) as { plugins: Record<string, unknown>[] };
    for (const candidate of [{}, { fingerprint: "" }, { fingerprint: 7 }, null, "x"]) {
      const mutated = { ...raw, plugins: [{ ...raw.plugins[0], integrity: candidate }] };
      expect(parseOmegaPluginRegistry(mutated, parseManifest).plugins).toEqual([]);
    }
  });

  it("keeps a well-formed fingerprint so every consumer may read it as a string", () => {
    const registry = upsertOmegaPlugin({ protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL, plugins: [] }, installed());
    const reparsed = parseOmegaPluginRegistry(JSON.parse(JSON.stringify(registry)), parseManifest);
    expect(typeof reparsed.plugins[0]?.integrity.fingerprint).toBe("string");
    expect(reparsed.plugins[0]?.integrity.fingerprint.length).toBeGreaterThan(0);
  });
});

describe("registry mutation", () => {
  const empty = { protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL, plugins: [] } as const;

  it("upsert replaces by id and keeps the list sorted", () => {
    const one = upsertOmegaPlugin(empty, installed({ id: "z.one" }));
    const two = upsertOmegaPlugin(one, installed({ id: "a.two" }));
    expect(two.plugins.map((p) => p.id)).toEqual(["a.two", "z.one"]);
    const replaced = upsertOmegaPlugin(two, installed({ id: "z.one", version: "2.0.0" }));
    expect(replaced.plugins).toHaveLength(2);
    expect(replaced.plugins.find((p) => p.id === "z.one")?.version).toBe("2.0.0");
  });

  it("remove and enable/disable behave, and an unknown id is reported as undefined", () => {
    const one = upsertOmegaPlugin(empty, installed());
    expect(removeOmegaPlugin(one, "acme.wordcount").plugins).toEqual([]);
    expect(setOmegaPluginEnabled(one, "acme.wordcount", false)?.plugins[0]?.enabled).toBe(false);
    expect(setOmegaPluginEnabled(one, "nope.nope", false)).toBeUndefined();
  });
});
