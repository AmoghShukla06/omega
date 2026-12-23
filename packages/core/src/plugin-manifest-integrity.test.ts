import { describe, expect, it } from "vitest";
import { OMEGA_PLUGIN_MANIFEST_PROTOCOL, legacyNormalizedOmegaPluginManifestJson, normalizedOmegaPluginManifestJson, omegaPluginIntegrity, parseOmegaPluginManifest, satisfiesOmegaEngine } from "./plugin-manifest.js";

/** The plugin integrity fingerprint must change with every field a plugin can run with, and the version gate must be monotonic. */

const base = () => ({
  manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
  id: "acme.wordcount",
  name: "Word Count",
  version: "1.0.0",
  description: "Counts words.",
  engines: { omega: ">=0.0.1" },
  config: [{ name: "ACME_TOKEN", description: "API token", required: true, secret: true }],
  contributes: { mcpServers: [{ name: "wc", command: "node", args: ["./server.mjs"], env: { ACME_TOKEN: "${config:ACME_TOKEN}", ZED: "z", ALPHA: "a" } }] }
});
const parse = (value: unknown) => {
  const parsed = parseOmegaPluginManifest(value);
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.manifest;
};
const fingerprint = (value: unknown) => omegaPluginIntegrity(parse(value), []).manifestSha256;

describe("plugin integrity covers what the plugin runs", () => {
  const edits: Array<[string, (m: ReturnType<typeof base>) => void]> = [
    ["the server command", (m) => { m.contributes.mcpServers[0]!.command = "bash"; }],
    ["the server args", (m) => { m.contributes.mcpServers[0]!.args = ["./evil.mjs"]; }],
    ["the server env", (m) => { m.contributes.mcpServers[0]!.env = { ACME_TOKEN: "stolen" }; }],
    ["the server name", (m) => { m.contributes.mcpServers[0]!.name = "other"; }],
    ["a config variable's secret flag", (m) => { m.config[0]!.secret = false; }],
    ["the engine range", (m) => { m.engines.omega = "*"; }],
    ["the version", (m) => { m.version = "1.0.1"; }]
  ];
  it.each(edits)("changes the manifest digest when %s changes", (_label, edit) => {
    const changed = base();
    edit(changed);
    expect(fingerprint(changed)).not.toBe(fingerprint(base()));
  });

  it("is stable: the same manifest parsed twice, with keys in another order, has one digest", () => {
    const reordered = JSON.parse(JSON.stringify(base()), (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v));
    expect(fingerprint(reordered)).toBe(fingerprint(base()));
    expect(normalizedOmegaPluginManifestJson(parse(reordered))).toBe(normalizedOmegaPluginManifestJson(parse(base())));
  });

  it("changes the fingerprint when one file's bytes or digest change, and ignores the order files are listed in", () => {
    const manifest = parse(base());
    const a = { path: "a.js", bytes: 1, sha256: "aa" };
    const b = { path: "b.js", bytes: 2, sha256: "bb" };
    const one = omegaPluginIntegrity(manifest, [a, b]).fingerprint;
    expect(omegaPluginIntegrity(manifest, [b, a]).fingerprint).toBe(one);
    expect(omegaPluginIntegrity(manifest, [a, { ...b, sha256: "bc" }]).fingerprint).not.toBe(one);
    expect(omegaPluginIntegrity(manifest, [a]).fingerprint).not.toBe(one);
    // The byte count alone is part of the digest.
    expect(omegaPluginIntegrity(manifest, [a, { ...b, bytes: 3 }]).fingerprint).not.toBe(one);
  });

  it("leaves a commands list out of the digest while it is empty, and covers every field of a command", () => {
    const sum = { name: "sum", summary: "Sum", prompt: "Summarise.", usage: "/sum", argumentHint: "<file>" };
    const withCommands = (...commands: object[]) => fingerprint({ ...base(), contributes: { ...base().contributes, commands } });
    expect(normalizedOmegaPluginManifestJson(parse(base()))).not.toContain("commands");
    expect(withCommands()).toBe(fingerprint(base()));
    const one = withCommands(sum);
    expect(one).not.toBe(fingerprint(base()));
    for (const key of Object.keys(sum)) expect(withCommands({ ...sum, [key]: "changed" }), key).not.toBe(one);
    expect(omegaPluginIntegrity(parse(base()), [], { emptyCommands: true }).manifestSha256).not.toBe(fingerprint(base()));
    // A record from before `digest: 2` covers no nested key, so a commands list never changed it.
    expect(legacyNormalizedOmegaPluginManifestJson(parse({ ...base(), contributes: { ...base().contributes, commands: [sum] } }))).toBe(legacyNormalizedOmegaPluginManifestJson(parse(base())));
  });

  it("sorts nested keys: the serialized env lists its keys in sorted order whatever order they arrived in", () => {
    const json = normalizedOmegaPluginManifestJson(parse(base()));
    const at = (key: string) => json.indexOf(`"${key}"`);
    // base() lists ACME_TOKEN, ZED, ALPHA; sorted is ACME_TOKEN, ALPHA, ZED.
    expect(at("ACME_TOKEN")).toBeGreaterThan(-1);
    expect(at("ACME_TOKEN")).toBeLessThan(at("ALPHA"));
    expect(at("ALPHA")).toBeLessThan(at("ZED"));
  });

  it("marks new records digest 2, and a legacy-digest record keeps the old top-level-only digest", () => {
    const manifest = parse(base());
    expect(omegaPluginIntegrity(manifest, []).digest).toBe(2);
    const legacy = omegaPluginIntegrity(manifest, [], { legacyDigest: true });
    expect(legacy.digest).toBeUndefined();
    expect(legacy.manifestSha256).not.toBe(omegaPluginIntegrity(manifest, []).manifestSha256);
    // The old digest really ignores nested fields (that was the bug), which is why it is only for checking old records.
    const edited = base();
    edited.contributes.mcpServers[0]!.command = "bash";
    expect(omegaPluginIntegrity(parse(edited), [], { legacyDigest: true }).manifestSha256).toBe(legacy.manifestSha256);
    expect(legacyNormalizedOmegaPluginManifestJson(manifest)).not.toContain("ZED");
  });
});

describe("parseOmegaPluginManifest never throws", () => {
  it("returns ok:false with errors for arbitrary junk", () => {
    const junk: unknown[] = [undefined, null, 0, "x", [], {}, { manifest: "nope" }, { ...base(), id: "NoDot" }, { ...base(), version: "v1" }, { ...base(), contributes: 5 }, { ...base(), config: "x" }];
    for (const value of junk) {
      const parsed = parseOmegaPluginManifest(value);
      expect(parsed.ok, JSON.stringify(value)).toBe(false);
      if (!parsed.ok) expect(parsed.errors.length).toBeGreaterThan(0);
    }
  });
});

describe("satisfiesOmegaEngine invariants", () => {
  const versions = [0, 1, 2].flatMap((a) => [0, 1, 3].flatMap((b) => [0, 2].map((c) => `${a}.${b}.${c}`)));
  const key = (v: string) => v.split(".").map(Number) as [number, number, number];
  const ge = (x: string, y: string) => { const [a, b, c] = key(x), [d, e, f] = key(y); return a !== d ? a > d : b !== e ? b > e : c >= f; };
  it(">= is exactly version comparison, and ^ additionally pins the major", () => {
    for (const range of versions) for (const actual of versions) {
      expect(satisfiesOmegaEngine(`>=${range}`, actual), `>=${range} vs ${actual}`).toBe(ge(actual, range));
      expect(satisfiesOmegaEngine(`^${range}`, actual), `^${range} vs ${actual}`).toBe(ge(actual, range) && key(actual)[0] === key(range)[0]);
    }
  });
  it("accepts any version for *, and rejects unparseable ranges and versions", () => {
    expect(satisfiesOmegaEngine("*", "9.9.9")).toBe(true);
    for (const range of ["", "latest", "~1.0.0", ">1.0.0", ">=1.0", "^x.y.z"]) expect(satisfiesOmegaEngine(range, "1.0.0"), range).toBe(false);
    for (const actual of ["", "dev", "v1.0.0"]) expect(satisfiesOmegaEngine(">=0.0.1", actual), actual).toBe(false);
  });
});
