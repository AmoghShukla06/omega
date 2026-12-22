import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DISTRIBUTION_FILE,
  OWNED_ZONES,
  docsUrl,
  installSteps,
  isOwnedHost,
  loadDistribution,
  mapSpecifier,
  normalizePypiName,
  npmNameMap,
  npmScope,
  publishedNpmName,
  registryVerdict,
  releaseServerBaseUrl,
  validateDistribution
} from "./coordinates.mjs";

const raw = () => JSON.parse(readFileSync(DISTRIBUTION_FILE, "utf8"));
const withChange = (change) => {
  const config = raw();
  change(config);
  return config;
};

test("the shipped distribution preserves the configured npm names without a Python coordinate", () => {
  const dist = loadDistribution();
  assert.ok(dist.names.npm === "@future-agi/omega", "the configured npm name is retained");
  assert.ok(!Object.hasOwn(dist.names, "pypi"), "the shipped names contain no Python coordinate");
  assert.ok(dist.links.repository === "https://github.com/future-agi/omega", "the public repository remains unchanged");
  assert.ok(publishedNpmName(dist, "@omega/cli") === "@future-agi/omega", "the CLI derives its npm name from the distribution");
  assert.ok(publishedNpmName(dist, "@omega/core") === "@future-agi/omega-core", "core derives its npm name from the distribution");
  assert.ok(npmScope(dist) === "@future-agi", "the npm scope remains unchanged");
  for (const published of npmNameMap(dist).values()) assert.ok(published.startsWith("@future-agi/omega"), "every shipped npm name uses the configured prefix");
});

test("changing the one value renames everything, with nothing left on the old names", () => {
  const dist = validateDistribution(withChange((config) => (config.names.npm = "@acme/agents")));
  assert.equal(publishedNpmName(dist, "@omega/cli"), "@acme/agents");
  assert.equal(mapSpecifier(dist, "@omega/core/testing"), "@acme/agents-core/testing");
  assert.deepEqual(installSteps(dist, { registry: "https://npm.example/" }).steps, ["npm config set @acme:registry https://npm.example/", "npm install -g @acme/agents", "omega --help"]);
});

test("held npm names are refused and a held Python spelling cannot restore a shipped coordinate", () => {
  assert.throws(() => validateDistribution(withChange((config) => (config.names.npm = "@omega/cli"))), /third-party-held/, "held npm coordinates remain forbidden");
  assert.throws(() => validateDistribution(withChange((config) => {
    config.names.pypi = "Omega_Agents";
    config.thirdPartyHeld.pypi = ["omega-agents"];
  })), /remove the legacy Python coordinate/, "held Python spellings are rejected as removed coordinates");
  assert.throws(() => validateDistribution(withChange((config) => (config.names.npm = "omega"))), /scoped npm name/, "npm coordinates must remain scoped");
  assert.ok(normalizePypiName("Future.AGI__Omega") === "future-agi-omega", "PEP 503 normalization remains available for safety lookups");
});

test("the publish placeholder must be loopback, and no public registry may be a private channel", () => {
  assert.throws(() => validateDistribution(withChange((config) => (config.channel.placeholderRegistry = "https://registry.npmjs.org/"))), /loopback/);
  assert.throws(() => validateDistribution(withChange((config) => (config.channel.privateHosts = ["registry.npmjs.org"]))), /public registry/);
  assert.throws(() => validateDistribution(withChange((config) => (config.channel.privateHosts = ["https://x.example"]))), /bare host name/);
});

test("a release must ship the core library that omega init's projects depend on", () => {
  assert.throws(() => validateDistribution(withChange((config) => (config.ship.libraries = config.ship.libraries.filter((name) => name !== "@omega/core")))), /must include @omega\/core/);
});

test("defensive npm names cannot collide and defensive Python names cannot restore a shipped coordinate", () => {
  assert.throws(() => validateDistribution(withChange((config) => config.defensive.npm.push("@future-agi/omega-core"))), /name we ship/, "defensive npm names cannot shadow shipped packages");
  assert.throws(() => validateDistribution(withChange((config) => {
    config.names.pypi = "example-agents";
    config.defensive.pypi = ["example_agents"];
  })), /remove the legacy Python coordinate/, "defensive metadata does not permit a shipped Python coordinate");
});

test("defensive and third-party PyPI metadata remain valid without a shipped Python coordinate", () => {
  const config = withChange((config) => {
    config.defensive.pypi = ["example_agents"];
    config.thirdPartyHeld.pypi = ["omega-agents"];
  });
  const dist = validateDistribution(config);
  assert.ok(!Object.hasOwn(dist.names, "pypi"), "safety metadata adds no shipped Python coordinate");
  assert.ok(dist.defensive.pypi.includes("example_agents"), "defensive PyPI names remain available for lookups");
  assert.ok(dist.thirdPartyHeld.pypi.includes("omega-agents"), "held PyPI names remain available for lookups");
  assert.throws(() => validateDistribution(withChange((config) => { config.defensive.pypi = ["bad name"]; })), /defensive\.pypi: .* is not a valid PyPI name/, "invalid defensive PyPI names remain forbidden");
  assert.throws(() => validateDistribution(withChange((config) => { config.channel.privateHosts = ["pypi.org"]; })), /public registry/, "PyPI cannot become a private publish channel");
});

test("a specifier for an @omega package that is not shipped cannot be mapped", () => {
  const dist = loadDistribution();
  assert.throws(() => mapSpecifier(dist, "@omega/server"), /not a shipped package/);
  assert.equal(mapSpecifier(dist, "node:fs"), "node:fs");
  assert.equal(mapSpecifier(dist, "@omega-other/x"), "@omega-other/x");
});

test("only loopback or a configured private channel may receive a publish", () => {
  const dist = loadDistribution();
  assert.equal(registryVerdict(dist, "http://127.0.0.1:4873/").allowed, true);
  assert.equal(registryVerdict(dist, "http://localhost:48731/").allowed, true);
  for (const url of ["https://registry.npmjs.org/", "https://registry.yarnpkg.com/", "https://upload.pypi.org/legacy/", "https://npm.example.com/", "not a url"]) {
    assert.equal(registryVerdict(dist, url).allowed, false, url);
  }
  const withChannel = validateDistribution(withChange((config) => (config.channel.privateHosts = ["us-central1-npm.pkg.dev"])));
  assert.equal(registryVerdict(withChannel, "https://us-central1-npm.pkg.dev/proj/repo/").allowed, true);
  assert.equal(registryVerdict(withChannel, "http://us-central1-npm.pkg.dev/proj/repo/").allowed, false);
});

test("only the public repository and its issue tracker may use GitHub; other published URLs stay on owned zones", () => {
  const dist = loadDistribution();
  assert.deepEqual(OWNED_ZONES, ["futureagi.com"]);
  assert.equal(docsUrl(dist), "https://docs.futureagi.com/");
  assert.equal(releaseServerBaseUrl(dist), "", "no release server is configured: no Future AGI host serves releases yet");
  assert.equal(releaseServerBaseUrl(validateDistribution(withChange((config) => { config.releaseServer.baseUrl = "https://releases.futureagi.com/"; }))), "https://releases.futureagi.com");
  assert.equal(isOwnedHost("docs.futureagi.com"), true);
  assert.equal(isOwnedHost("futureagi.com."), true);
  for (const host of ["futureagi.dev", "releases.futureagi.dev", "futureagi.com.evil.example", "notfutureagi.com"]) assert.equal(isOwnedHost(host), false, host);
  for (const [field, value, pattern] of [
    ["releaseServer.baseUrl", "https://releases.futureagi.dev", /releaseServer\.baseUrl: releases\.futureagi\.dev is not on a zone/],
    ["releaseServer.baseUrl", "http://releases.futureagi.com", /is not https/],
    ["releaseServer.baseUrl", "https://u:p@releases.futureagi.com", /credentials, a query or a fragment/],
    ["links.docs", "https://github.com/future-agi/omega", /links\.docs: github\.com is not on a zone/],
    ["links.homepage", "https://github.com/future-agi/omega", /links\.homepage: github\.com is not on a zone/],
    ["links.homepage", "http://docs.futureagi.com/docs/omega/", /links\.homepage: .*is not https/],
    ["links.issues", "https://gitlab.com/future-agi/omega/issues", /links\.issues: gitlab\.com is not on a zone/],
    ["links.repository", "https://gitlab.com/x/y", /links\.repository: .* must be a public https:\/\/github\.com/]
  ]) {
    const [key, sub] = field.split(".");
    assert.throws(() => validateDistribution(withChange((config) => { config[key] = { ...config[key], [sub]: value }; })), pattern, field);
  }
  assert.equal(validateDistribution(withChange((config) => { config.links.repository = "https://github.com/example/omega"; })).links.repository, "https://github.com/example/omega");
  assert.equal(validateDistribution(withChange((config) => { delete config.links.repository; })).links.repository, undefined);
  assert.throws(() => validateDistribution(withChange((config) => { delete config.links.docs; })), /links\.docs must name/);
  assert.throws(() => validateDistribution(withChange((config) => { delete config.releaseServer; })), /releaseServer\.baseUrl must be a string/);
  assert.equal(releaseServerBaseUrl(validateDistribution(withChange((config) => { config.releaseServer.baseUrl = ""; }))), "", "empty is allowed: no server, and the installer refuses");
});

test("an npm-only config validates without weakening npm coordinate and channel checks", () => {
  const config = raw();
  assert.ok(validateDistribution(config) === config, "npm-only validation returns the supplied configuration");
  assert.ok(Object.isFrozen(config), "validated configurations remain frozen");
  for (const [change, error] of [
    [(config) => { delete config.names.npm; }, /scoped npm name/],
    [(config) => { config.names.npm = "omega"; }, /scoped npm name/],
    [(config) => { config.names.npm = "@omega/cli"; }, /third-party-held/],
    [(config) => { config.thirdPartyHeld.npm = []; }, /must list the names/],
    [(config) => { config.channel.privateHosts = ["registry.npmjs.org"]; }, /public registry/],
    [(config) => { config.channel.placeholderRegistry = "https://registry.npmjs.org/"; }, /loopback/],
    [(config) => { config.ship.libraries = []; }, /must include @omega\/core/],
    [(config) => { config.defensive.npm.push(`${config.names.npm}-core`); }, /name we ship/]
  ]) {
    const invalid = raw();
    change(invalid);
    assert.throws(() => validateDistribution(invalid), error, "npm-only validation retains coordinate and registry safeguards");
  }
});

test("every present legacy Python coordinate is rejected regardless of its value", () => {
  for (const legacy of [undefined, null, "", "bad name", 17, false, {}, [], "Example-Agents"]) {
    const config = withChange((config) => { config.names.pypi = legacy; });
    assert.ok(Object.hasOwn(config.names, "pypi"), "the refusal fixture includes an own legacy coordinate even when undefined");
    assert.throws(() => validateDistribution(config), /remove the legacy Python coordinate/, "every own legacy Python coordinate requires removal");
  }
});

test("the shipped config names no Python distribution and validates", () => {
  const config = raw();
  assert.ok(!Object.hasOwn(config.names, "pypi"), "the shipped config has no legacy Python coordinate");
  assert.doesNotMatch(JSON.stringify(config.names), /\b(?:pypi|python)\b/i, "shipped coordinates remain npm-only without restricting defensive metadata");
  assert.ok(validateDistribution(config) === config, "the shipped npm-only configuration validates unchanged");
});
