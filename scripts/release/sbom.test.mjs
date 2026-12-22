import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { provenanceStatement } from "./attest.mjs";
import { loadDistribution } from "./coordinates.mjs";
import { buildSbom, componentsFromInputs, contentUuid, cyclonedxLicense, mergeComponents, npmPurl } from "./sbom.mjs";

const dist = loadDistribution();

test("purls encode the scope and licenses map to SPDX ids or expressions", () => {
  assert.equal(npmPurl("@futureagi/omega", "1.0.0"), "pkg:npm/%40futureagi/omega@1.0.0");
  assert.equal(npmPurl("react", "18.3.1"), "pkg:npm/react@18.3.1");
  assert.deepEqual(cyclonedxLicense("MIT"), [{ license: { id: "MIT" } }]);
  assert.deepEqual(cyclonedxLicense("(MIT OR Apache-2.0)"), [{ expression: "(MIT OR Apache-2.0)" }]);
  assert.deepEqual(cyclonedxLicense(undefined), [{ license: { name: "UNKNOWN" } }]);
});

test("the serial number is an RFC 4122 UUID fixed by the content", () => {
  const a = contentUuid("abc");
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(a, contentUuid("abc"));
  assert.notEqual(a, contentUuid("abd"));
});

test("inlined inputs group by owning package; first-party code that is not published gets no purl", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "omega-sbom-test-"));
  try {
    const write = async (file, text) => {
      await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await writeFile(path.join(repo, file), text);
    };
    await write("packages/cli/dist/index.js", "");
    await write("packages/cli/package.json", JSON.stringify({ name: "@omega/cli", version: "0.0.1", license: "Apache-2.0" }));
    await write("packages/core/dist/a.js", "");
    await write("packages/core/package.json", JSON.stringify({ name: "@omega/core", version: "0.0.1", license: "Apache-2.0" }));
    await write("packages/managed-client/dist/a.js", "");
    await write("packages/managed-client/package.json", JSON.stringify({ name: "@omega/managed-client", version: "0.0.1", license: "Apache-2.0" }));
    await write("node_modules/.pnpm/ink@6.8.0/node_modules/ink/package.json", JSON.stringify({ name: "ink", version: "6.8.0", license: "MIT" }));
    await write("node_modules/.pnpm/ink@6.8.0/node_modules/ink/build/index.js", "");
    await write("node_modules/.pnpm/ink@6.8.0/node_modules/ink/build/sub/package.json", JSON.stringify({ type: "module" }));
    await write("node_modules/.pnpm/ink@6.8.0/node_modules/ink/build/sub/x.js", "");
    const inputs = {
      "dist/index.js": { bytes: 1 },
      "../core/dist/a.js": { bytes: 2 },
      "../managed-client/dist/a.js": { bytes: 3 },
      "../../node_modules/.pnpm/ink@6.8.0/node_modules/ink/build/index.js": { bytes: 4 },
      "../../node_modules/.pnpm/ink@6.8.0/node_modules/ink/build/sub/x.js": { bytes: 5 },
      "omega-empty-devtools:react-devtools-core": { bytes: 6 }
    };
    const components = componentsFromInputs(dist, { inputs, baseDir: path.join(repo, "packages", "cli"), repoRoot: repo, version: "2.0.0", relationship: "inlined-in-cli-bundle" });
    const byName = Object.fromEntries(components.map((entry) => [entry.name, entry]));
    assert.deepEqual(Object.keys(byName).sort(), ["@future-agi/omega", "@future-agi/omega-core", "@future-agi/omega-managed-client", "ink"]);
    assert.equal(byName.ink.files, 2, "a nameless nested package.json does not split a package");
    assert.equal(byName["@future-agi/omega-core"].published, true);
    assert.equal(byName["@future-agi/omega-managed-client"].published, false);
    const sbom = buildSbom({ staged: { published: "@future-agi/omega", sha512: "aa", sha256: "bb" }, manifest: { version: "2.0.0", license: "Apache-2.0", repository: { url: "git+https://x" } }, components: mergeComponents(components), timestamp: "2026-10-19T00:00:00.000Z", kind: "cli" });
    assert.equal(sbom.bomFormat, "CycloneDX");
    assert.equal(sbom.specVersion, "1.5");
    assert.equal(sbom.metadata.component.type, "application");
    assert.deepEqual(sbom.metadata.component.hashes[0], { alg: "SHA-512", content: "aa" });
    const listed = Object.fromEntries(sbom.components.map((entry) => [`${entry.group ?? ""}/${entry.name}`, entry]));
    assert.equal(listed["@future-agi/omega"], undefined, "the root is not its own component");
    assert.equal(listed["@future-agi/omega-managed-client"].purl, undefined);
    assert.equal(listed["@future-agi/omega-core"].purl, "pkg:npm/%40future-agi/omega-core@2.0.0");
    assert.equal(listed["/ink"].purl, "pkg:npm/ink@6.8.0");
    assert.equal(sbom.dependencies[0].dependsOn.length, sbom.components.length);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("the provenance statement names each tarball by digest and the source commit, unsigned", () => {
  const statement = provenanceStatement(
    { packages: [{ published: "@futureagi/omega", workspace: "@omega/cli", sha512: "ff" }], version: "1.0.0", names: dist.names, sourceCommit: "a".repeat(40), sourceRepository: "https://github.com/future-agi/omega", node: "v22", npm: "10", startedOn: "s", finishedOn: "f", invocationId: "i" },
    {}
  );
  assert.equal(statement._type, "https://in-toto.io/Statement/v1");
  assert.equal(statement.predicateType, "https://slsa.dev/provenance/v1");
  assert.deepEqual(statement.subject, [{ name: "pkg:npm/%40futureagi/omega@1.0.0", digest: { sha512: "ff" } }]);
  assert.deepEqual(statement.predicate.buildDefinition.resolvedDependencies[0].digest, { gitCommit: "a".repeat(40) });
  assert.equal(statement.predicate.runDetails.builder.id, "urn:omega:builder:local-unattested");
  assert.deepEqual(Object.keys(statement).sort(), ["_type", "predicate", "predicateType", "subject"]);
});
