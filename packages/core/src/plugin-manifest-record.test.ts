import { describe, expect, it } from "vitest";

import {
  OMEGA_PLUGIN_MANIFEST_PROTOCOL,
  parseOmegaPluginManifest,
  type OmegaPluginManifest
} from "./plugin-manifest.js";
import { restoreRecordedOmegaPluginManifest } from "./plugin-manifest-record.js";
import { parseOmegaPluginRegistry, OMEGA_PLUGIN_REGISTRY_PROTOCOL } from "./plugin-registry.js";

const declaring = {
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
};

function parseOk(value: unknown): OmegaPluginManifest {
  const parsed = parseOmegaPluginManifest(value);
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.manifest;
}

/** The bytes `writePluginRegistry` puts on disk for a manifest, and reads back. */
const roundTrip = (manifest: OmegaPluginManifest): unknown => JSON.parse(JSON.stringify(manifest));

describe("restoreRecordedOmegaPluginManifest", () => {
  it("restores what the record carried but the parser could no longer derive", () => {
    const installed = parseOk(declaring);
    expect(installed.unsupportedContributions).toEqual(["hooks", "providers"]);

    const stored = roundTrip(installed);
    // Measured before: re-parsing the stored copy answers [] — `contributes` now holds only mcpServers.
    expect(parseOk(stored).unsupportedContributions).toEqual([]);

    expect(restoreRecordedOmegaPluginManifest(parseOk(stored), stored).unsupportedContributions)
      .toEqual(["hooks", "providers"]);
  });

  it("keeps a recorded list of command names, which loads no prompt command", () => {
    const installed = parseOk({ ...declaring, contributes: { ...declaring.contributes, commands: ["hello"] } });
    expect(installed.unsupportedContributions).toEqual(["commands", "hooks", "providers"]);
    const stored = roundTrip(installed);
    expect(restoreRecordedOmegaPluginManifest(parseOk(stored), stored).unsupportedContributions)
      .toEqual(["commands", "hooks", "providers"]);
  });

  it("ignores a record that names a SUPPORTED contribution point as unsupported", () => {
    const stored = { ...(roundTrip(parseOk(declaring)) as object), unsupportedContributions: ["mcpServers"] };
    expect(restoreRecordedOmegaPluginManifest(parseOk(stored), stored).unsupportedContributions).toEqual([]);
  });

  it("ignores a missing, non-array or non-string recorded claim rather than throwing", () => {
    const manifest = parseOk(declaring);
    for (const record of [undefined, null, "commands", { unsupportedContributions: "commands" }, { unsupportedContributions: [1, ""] }]) {
      expect(restoreRecordedOmegaPluginManifest(manifest, record).unsupportedContributions).toEqual(["hooks", "providers"]);
    }
  });

  it("unions the recorded names with any the parser still derived, deduped and sorted", () => {
    const manifest = parseOk(declaring);
    const merged = restoreRecordedOmegaPluginManifest(manifest, { unsupportedContributions: ["hooks", "themes"] });
    expect(merged.unsupportedContributions).toEqual(["hooks", "providers", "themes"]);
  });
});

describe("parseOmegaPluginRegistry", () => {
  it("applies the restore itself, so a caller passing the author-facing parser cannot lose the claim", () => {
    const installed = parseOk(declaring);
    const registry = parseOmegaPluginRegistry(
      {
        protocol: OMEGA_PLUGIN_REGISTRY_PROTOCOL,
        plugins: [{
          id: "qa.probe2",
          version: "1.0.0",
          root: "/tmp/qa-probe2",
          enabled: true,
          installedAt: "2026-09-11T00:00:00.000Z",
          source: { kind: "local", path: "/tmp/qa-probe2" },
          manifest: roundTrip(installed),
          integrity: { algorithm: "sha256", manifestSha256: "a", filesSha256: "b", fingerprint: "c", files: [] }
        }]
      },
      (raw) => {
        const parsed = parseOmegaPluginManifest(raw);
        return parsed.ok ? parsed.manifest : undefined;
      }
    );
    expect(registry.plugins[0]?.manifest.unsupportedContributions).toEqual(["hooks", "providers"]);
  });
});
