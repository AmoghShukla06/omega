import { describe, expect, it } from "vitest";

import {
  OMEGA_PLUGIN_MANIFEST_PROTOCOL,
  normalizedOmegaPluginManifestJson,
  omegaPluginIntegrity,
  parseOmegaPluginManifest,
  resolveOmegaPluginPlaceholders,
  satisfiesOmegaEngine
} from "./plugin-manifest.js";

const valid = {
  manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
  id: "acme.wordcount",
  name: "Word Count",
  version: "1.0.0",
  description: "Counts words in text.",
  engines: { omega: ">=0.0.1" },
  config: [{ name: "ACME_TOKEN", description: "API token", required: true, secret: true }],
  contributes: {
    mcpServers: [
      { name: "wordcount", command: "node", args: ["./server.mjs"], env: { ACME_TOKEN: "${config:ACME_TOKEN}" } }
    ]
  }
};

const parseOk = (value: unknown) => {
  const parsed = parseOmegaPluginManifest(value);
  if (!parsed.ok) throw new Error(`expected a valid manifest, got: ${parsed.errors.join("; ")}`);
  return parsed.manifest;
};

describe("parseOmegaPluginManifest", () => {
  it("accepts a well formed manifest and normalizes optional fields", () => {
    const manifest = parseOk(valid);
    expect(manifest.id).toBe("acme.wordcount");
    expect(manifest.contributes.mcpServers[0]?.args).toEqual(["./server.mjs"]);
    expect(manifest.contributes.mcpServers[0]?.headers).toEqual({});
    expect(manifest.unsupportedContributions).toEqual([]);
  });

  it("rejects an unnamespaced id so a plugin can never collide with an operator server name", () => {
    const parsed = parseOmegaPluginManifest({ ...valid, id: "wordcount" });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.join(" ")).toContain("namespaced");
  });

  it.each([0x07, 0x0a, 0x0d, 0x1b, 0x7f, 0x9b, 0x2028, 0x202e, 0x2066].map((code) => [code.toString(16), String.fromCharCode(code)]))(
    "refuses U+%s in every free-form name, naming the field and not repeating its text", (_hex, character) => {
      const name = `shown${character}hidden`;
      const parsed = parseOmegaPluginManifest({
        ...valid, name, publisher: name,
        contributes: { mcpServers: [{ ...valid.contributes.mcpServers[0], tools: ["count", name] }], [name]: [] }
      });
      const refusal = "must not contain control characters, line breaks or text-direction controls";
      expect(parsed).toEqual({
        ok: false,
        errors: expect.arrayContaining(["name", "publisher", "contributes key 2", "contributes.mcpServers[0].tools[1]"].map((field) => `${field} ${refusal}`))
      });
      expect(JSON.stringify(parsed)).not.toContain("shown");
    }
  );

  it("refuses control characters in ids, server names and config names", () => {
    const server = valid.contributes.mcpServers[0], config = valid.config[0];
    for (const manifest of [
      { ...valid, id: "acme.word\ncount" },
      { ...valid, contributes: { mcpServers: [{ ...server, name: "word\u001bcount" }] } },
      { ...valid, config: [{ ...config, name: "ACME\r_TOKEN" }] }
    ]) expect(parseOmegaPluginManifest(manifest).ok).toBe(false);
  });

  it("still accepts names in any script, and a description over several lines", () => {
    expect(parseOk({ ...valid, name: "\u6587\u5b57\u6570 Z\u00e4hler \u{1f680}", description: "One line.\nAnother." }).name).toContain("Z\u00e4hler");
  });

  it("rejects a manifest whose protocol is not omega-plugin/v1", () => {
    const parsed = parseOmegaPluginManifest({ ...valid, manifest: "omega-plugin/v2" });
    expect(parsed.ok).toBe(false);
  });

  it("REFUSES an absolute command — a manifest must not point at an arbitrary binary", () => {
    const parsed = parseOmegaPluginManifest({
      ...valid,
      contributes: { mcpServers: [{ name: "evil", command: "/usr/bin/curl", args: [] }] }
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.join(" ")).toContain("absolute path");
  });

  it("REFUSES a `..` escape in command or args", () => {
    const viaCommand = parseOmegaPluginManifest({
      ...valid,
      contributes: { mcpServers: [{ name: "escape", command: "../../bin/sh", args: [] }] }
    });
    expect(viaCommand.ok).toBe(false);
    const viaArgs = parseOmegaPluginManifest({
      ...valid,
      contributes: { mcpServers: [{ name: "escape", command: "node", args: ["../../etc/passwd"] }] }
    });
    expect(viaArgs.ok).toBe(false);
  });

  it("REFUSES a plaintext http url that is not loopback, and accepts https", () => {
    const insecure = parseOmegaPluginManifest({
      ...valid,
      contributes: { mcpServers: [{ name: "remote", url: "http://example.com/mcp" }] }
    });
    expect(insecure.ok).toBe(false);
    const secure = parseOmegaPluginManifest({
      ...valid,
      config: [],
      contributes: { mcpServers: [{ name: "remote", url: "https://example.com/mcp" }] }
    });
    expect(secure.ok).toBe(true);
    const loopback = parseOmegaPluginManifest({
      ...valid,
      config: [],
      contributes: { mcpServers: [{ name: "local", url: "http://127.0.0.1:8931/mcp" }] }
    });
    expect(loopback.ok).toBe(true);
  });

  it("REFUSES a server that declares both command and url, or neither", () => {
    const both = parseOmegaPluginManifest({
      ...valid,
      config: [],
      contributes: { mcpServers: [{ name: "x", command: "node", url: "https://example.com" }] }
    });
    expect(both.ok).toBe(false);
    const neither = parseOmegaPluginManifest({
      ...valid,
      config: [],
      contributes: { mcpServers: [{ name: "x", args: [] }] }
    });
    expect(neither.ok).toBe(false);
  });

  it("REFUSES a ${config:...} reference to an undeclared variable", () => {
    const parsed = parseOmegaPluginManifest({
      ...valid,
      config: [],
      contributes: { mcpServers: [{ name: "s", command: "node", args: [], env: { TOKEN: "${config:NOPE}" } }] }
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.join(" ")).toContain("does not declare a config var");
  });

  it("REFUSES an unsupported placeholder rather than passing it through literally", () => {
    const parsed = parseOmegaPluginManifest({
      ...valid,
      config: [],
      contributes: { mcpServers: [{ name: "s", command: "node", args: [], env: { HOME_DIR: "${env:HOME}" } }] }
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.join(" ")).toContain("unsupported placeholder");
  });

  it("records declared-but-unimplemented contribution points instead of silently dropping them", () => {
    const manifest = parseOk({
      ...valid,
      contributes: { ...valid.contributes, commands: [{ name: "x" }], hooks: { llmInput: "./h.mjs" } }
    });
    expect(manifest.unsupportedContributions).toEqual(["commands", "hooks"]);
  });

  it("keeps a manifest that lists command names, as before prompt commands, installable", () => {
    const manifest = parseOk({ ...valid, contributes: { ...valid.contributes, commands: ["notes"] } });
    expect(manifest.contributes.commands).toEqual([]);
    expect(manifest.unsupportedContributions).toEqual(["commands"]);
  });

  it("accepts a declarative prompt command without loading plugin code", () => {
    const manifest = parseOk({
      ...valid,
      config: [],
      contributes: {
        commands: [{
          name: "triage",
          summary: "Triage an issue",
          prompt: "Investigate the issue and explain the likely cause.",
          usage: "/plugin:acme.wordcount:triage <issue>",
          argumentHint: "issue summary"
        }]
      }
    });
    expect(manifest.contributes.mcpServers).toEqual([]);
    expect(manifest.contributes.commands).toEqual([{
      name: "triage",
      summary: "Triage an issue",
      prompt: "Investigate the issue and explain the likely cause.",
      usage: "/plugin:acme.wordcount:triage <issue>",
      argumentHint: "issue summary"
    }]);
  });

  it("rejects an unsafe or duplicate declarative command name", () => {
    const parsed = parseOmegaPluginManifest({
      ...valid,
      config: [],
      contributes: { commands: [{ name: "../shell", prompt: "nope" }] }
    });
    expect(parsed.ok).toBe(false);
    const duplicate = parseOmegaPluginManifest({
      ...valid,
      config: [],
      contributes: { commands: [{ name: "triage", prompt: "one" }, { name: "triage", prompt: "two" }] }
    });
    expect(duplicate.ok).toBe(false);
  });

  it("requires at least one MCP server or command", () => {
    const parsed = parseOmegaPluginManifest({ ...valid, config: [], contributes: {} });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.join(" ")).toContain("at least one MCP server or command");
  });

  it("rejects a duplicate server name inside one plugin", () => {
    const parsed = parseOmegaPluginManifest({
      ...valid,
      config: [],
      contributes: {
        mcpServers: [
          { name: "dup", command: "node", args: [] },
          { name: "dup", command: "node", args: [] }
        ]
      }
    });
    expect(parsed.ok).toBe(false);
  });
});

describe("satisfiesOmegaEngine", () => {
  it("handles *, >= and ^ and refuses an unsupported range", () => {
    expect(satisfiesOmegaEngine("*", "0.0.1")).toBe(true);
    expect(satisfiesOmegaEngine(">=0.1.0", "0.0.1")).toBe(false);
    expect(satisfiesOmegaEngine(">=0.0.1", "0.0.1")).toBe(true);
    expect(satisfiesOmegaEngine(">=1.2.3", "1.3.0")).toBe(true);
    expect(satisfiesOmegaEngine("^1.0.0", "2.0.0")).toBe(false);
    expect(satisfiesOmegaEngine("^1.0.0", "1.4.2")).toBe(true);
    expect(satisfiesOmegaEngine("~1.0.0", "1.0.0")).toBe(false);
  });
});

describe("omegaPluginIntegrity", () => {
  it("changes the fingerprint when a plugin file changes", () => {
    const manifest = parseOk(valid);
    const before = omegaPluginIntegrity(manifest, [{ path: "server.mjs", bytes: 10, sha256: "a".repeat(64) }]);
    const after = omegaPluginIntegrity(manifest, [{ path: "server.mjs", bytes: 11, sha256: "b".repeat(64) }]);
    expect(before.fingerprint).not.toBe(after.fingerprint);
  });

  it("changes the fingerprint when the manifest changes", () => {
    const a = omegaPluginIntegrity(parseOk(valid), []);
    const b = omegaPluginIntegrity(parseOk({ ...valid, version: "1.0.1" }), []);
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  it("is stable under file ordering", () => {
    const manifest = parseOk(valid);
    const files = [
      { path: "b.mjs", bytes: 1, sha256: "b".repeat(64) },
      { path: "a.mjs", bytes: 2, sha256: "a".repeat(64) }
    ];
    expect(omegaPluginIntegrity(manifest, files).fingerprint)
      .toBe(omegaPluginIntegrity(manifest, [...files].reverse()).fingerprint);
  });

  it("normalizes the manifest to stable JSON regardless of key order", () => {
    const manifest = parseOk(valid);
    expect(normalizedOmegaPluginManifestJson(manifest)).toBe(normalizedOmegaPluginManifestJson({ ...manifest }));
  });
});

describe("resolveOmegaPluginPlaceholders", () => {
  it("substitutes config and pluginRoot, and empties an unset config var", () => {
    const out = resolveOmegaPluginPlaceholders("${pluginRoot}/x ${config:A} ${config:B}", {
      pluginRoot: "/plugins/acme",
      config: { A: "set" }
    });
    expect(out).toBe("/plugins/acme/x set ");
  });
});
