// registry-leftovers.mjs against fixtures and a loopback registry: no request leaves the host.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { loadDistribution, REPO_ROOT } from "./coordinates.mjs";
import {
  checkRegistries,
  dockerLeftovers,
  dockerTagLeftovers,
  isReleaseVersion,
  npmLeftovers,
  PUBLISHED_IMAGES,
  publishedPackages,
  remedy
} from "./registry-leftovers.mjs";

const SCRIPT = path.join(REPO_ROOT, "scripts", "release", "registry-leftovers.mjs");
const run = promisify(execFile);

test("only x.y.z with a major of 1 or more is a release", () => {
  for (const version of ["1.0.0", "1.0.1", "2.10.3", "10.0.0"]) assert.equal(isReleaseVersion(version), true, version);
  for (const version of ["0.0.0-stage", "0.0.0", "1.0.2-rc.1", "1.0.0+build", "01.0.0", "0.9.0", "", "latest"]) assert.equal(isReleaseVersion(version), false, version);
});

test("every package the release publishes is checked, not a sample", () => {
  const packages = publishedPackages(loadDistribution());
  assert.equal(packages.length, 32);
  assert.ok(packages.includes("@future-agi/omega"));
  assert.ok(packages.includes("@future-agi/omega-core"));
  assert.ok(packages.every((name) => /^@future-agi\/omega(-[a-z0-9-]+)?$/.test(name)), packages.join(" "));
});

test("an undeprecated non-release version is a leftover; a deprecated placeholder is not", () => {
  const doc = {
    "dist-tags": { latest: "1.0.1" },
    versions: { "0.0.0-stage": {}, "0.0.0": { deprecated: "placeholder; use the latest release" }, "1.0.0": {}, "1.0.1": {}, "1.0.2-rc.1": { deprecated: " " } }
  };
  assert.deepEqual(npmLeftovers("@future-agi/omega", doc), [
    { kind: "version", name: "@future-agi/omega", version: "0.0.0-stage" },
    { kind: "version", name: "@future-agi/omega", version: "1.0.2-rc.1" }
  ]);
  assert.deepEqual(npmLeftovers("@future-agi/omega", { "dist-tags": { latest: "1.0.1" }, versions: { "0.0.0-stage": { deprecated: "Staging build" }, "1.0.1": {} } }), []);
  assert.deepEqual(npmLeftovers("@future-agi/omega", { "dist-tags": { latest: "1.0.1", stage: "0.0.0-stage" }, versions: { "0.0.0-stage": { deprecated: "x" }, "1.0.1": {} } }), [
    { kind: "dist-tag", name: "@future-agi/omega", tag: "stage", version: "0.0.0-stage" }
  ]);
  assert.throws(() => npmLeftovers("@future-agi/omega", { error: "not found" }), /no versions object/);
});

test("Docker Hub omega-* repositories other than the published images are leftovers", () => {
  const names = ["future-agi", "frontend", ...PUBLISHED_IMAGES, "omega-cliatest", "omega-serveratest", "omega-studioatest", "omega-sandboxatest"];
  assert.deepEqual(dockerLeftovers(names).map((item) => item.repository), [
    "futureagi/omega-cliatest",
    "futureagi/omega-sandboxatest",
    "futureagi/omega-serveratest",
    "futureagi/omega-studioatest"
  ]);
  assert.deepEqual(dockerLeftovers(["frontend", ...PUBLISHED_IMAGES]), []);
});

test("a published image name passes only with release tags and latest", () => {
  assert.deepEqual(dockerTagLeftovers("omega-cli", ["latest", "1.0.1", "1.0.0"]), []);
  assert.deepEqual(dockerTagLeftovers("omega-cli", ["latest", "1.0.1", "stage", "0.0.0-stage", "1.0.2-rc.1"]).map((item) => item.tag), ["0.0.0-stage", "1.0.2-rc.1", "stage"]);
  assert.match(remedy({ kind: "docker-tag", repository: "futureagi/omega-cli", tag: "stage" }), /tag stage at https:\/\/hub\.docker\.com\/repository\/docker\/futureagi\/omega-cli\/tags/);
});

test("the published images are the ones docker-publish.yml pushes", async () => {
  const workflow = await readFile(path.join(REPO_ROOT, ".github", "workflows", "docker-publish.yml"), "utf8");
  const pushed = [...workflow.matchAll(/^#\s+ghcr\.io\/future-agi\/(omega-[a-z-]+)\s/gm)].map((match) => match[1]);
  assert.deepEqual([...pushed].sort(), [...PUBLISHED_IMAGES].sort());
});

test("each leftover names the owner's command that removes it", () => {
  assert.match(remedy({ kind: "version", name: "@future-agi/omega-core", version: "0.0.0-stage" }), /^npm deprecate "@future-agi\/omega-core@0\.0\.0-stage" "Not a release/);
  assert.equal(remedy({ kind: "dist-tag", name: "@future-agi/omega", tag: "stage", version: "0.0.0-stage" }), "npm dist-tag rm @future-agi/omega stage");
  assert.match(remedy({ kind: "docker", repository: "futureagi/omega-cliatest" }), /hub\.docker\.com\/repository\/docker\/futureagi\/omega-cliatest\/settings/);
});

/** A loopback npm registry and Docker Hub API serving the 12-13 state (or a clean one). */
async function withRegistry({ clean = false, failPackage } = {}, body) {
  const packages = new Set(publishedPackages(loadDistribution()));
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.headers.authorization) return send(400, { error: "credentials sent" });
    if (url.pathname.startsWith("/npm/")) {
      const name = decodeURIComponent(url.pathname.slice("/npm/".length));
      if (!packages.has(name)) return send(404, { error: "Not found" });
      if (name === failPackage) return send(503, { error: "unavailable" });
      const versions = { "1.0.0": {}, "1.0.1": {}, "0.0.0-stage": clean ? { deprecated: "Staging build, use 1.0.1 or later" } : {} };
      return send(200, { name, "dist-tags": { latest: "1.0.1" }, versions });
    }
    const tags = /^\/hub\/repositories\/futureagi\/(omega-[a-z]+)\/tags\/$/.exec(url.pathname);
    if (tags) {
      if (!PUBLISHED_IMAGES.includes(tags[1])) return send(404, {});
      return send(200, { next: null, results: ["latest", "1.0.1", "1.0.0", ...(clean || tags[1] !== "omega-cli" ? [] : ["stage"])].map((name) => ({ name })) });
    }
    if (url.pathname === "/hub/repositories/futureagi/") {
      const extra = clean ? [] : ["omega-cliatest", "omega-serveratest"];
      if (url.searchParams.get("page") === "2") return send(200, { next: null, results: [...extra, "omega-studioatest", "omega-sandboxatest"].filter((name) => !clean || !name.endsWith("atest")).map((name) => ({ name })) });
      return send(200, { next: `http://${req.headers.host}/hub/repositories/futureagi/?page=2`, results: ["frontend", ...PUBLISHED_IMAGES, ...extra].map((name) => ({ name })) });
    }
    return send(404, {});
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  try {
    return await body({ npmRegistry: `http://127.0.0.1:${port}/npm/`, dockerHub: `http://127.0.0.1:${port}/hub` }); // no trailing slash: it must still resolve under /hub/
  } finally {
    await new Promise((done) => server.close(done));
  }
}

test("the 12-13 registries report all 32 staging versions, the four test repositories and a test tag", async () => {
  await withRegistry({}, async ({ npmRegistry, dockerHub }) => {
    const { packages, leftovers } = await checkRegistries({ npmRegistry, dockerHub });
    assert.equal(packages.length, 32);
    assert.equal(leftovers.filter((item) => item.kind === "version" && item.version === "0.0.0-stage").length, 32);
    assert.deepEqual(leftovers.filter((item) => item.kind === "docker").map((item) => item.repository), [
      "futureagi/omega-cliatest", "futureagi/omega-serveratest", "futureagi/omega-sandboxatest", "futureagi/omega-studioatest"
    ].sort());
    assert.deepEqual(leftovers.filter((item) => item.kind === "docker-tag"), [{ kind: "docker-tag", repository: "futureagi/omega-cli", tag: "stage" }]);
    await assert.rejects(
      run(process.execPath, [SCRIPT, "--npm-registry", npmRegistry, "--docker-hub", dockerHub]),
      (error) => error.code === 1 && /37 leftover\(s\)/.test(error.stdout) && /npm deprecate "@future-agi\/omega-memory@0\.0\.0-stage"/.test(error.stdout)
    );
  });
});

test("clean registries pass, and an unanswered registry fails closed", async () => {
  await withRegistry({ clean: true }, async ({ npmRegistry, dockerHub }) => {
    const { stdout } = await run(process.execPath, [SCRIPT, "--json", "true", "--npm-registry", npmRegistry, "--docker-hub", dockerHub]);
    assert.deepEqual(JSON.parse(stdout), { packages: 32, leftovers: [] });
  });
  await withRegistry({ failPackage: "@future-agi/omega-sdk" }, async ({ npmRegistry, dockerHub }) => {
    await assert.rejects(checkRegistries({ npmRegistry, dockerHub }), /omega-sdk answered HTTP 503/);
    await assert.rejects(
      run(process.execPath, [SCRIPT, "--npm-registry", npmRegistry, "--docker-hub", dockerHub]),
      (error) => error.code === 2 && /nothing was judged clean/.test(error.stderr)
    );
  });
  await assert.rejects(run(process.execPath, [SCRIPT, "--bogus", "x"]), (error) => error.code === 2);
});
