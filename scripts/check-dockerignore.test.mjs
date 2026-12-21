// The Dockerfile runs `COPY . .` into the build stage, whose layers (and any
// image built with `--target build`) keep whatever .dockerignore lets through;
// the runtime image takes only the production tree from it. This test reads .dockerignore with Docker's
// matching rules (anchored patterns, `**`, last match wins, `!` re-includes,
// a matched directory excludes everything under it) and checks that local
// secrets and memory backups stay out while the build inputs stay in.
//
// examples/multinode/deploy/Dockerfile has its own Dockerfile.dockerignore.
// BuildKit uses that file INSTEAD of the root one, so the root's secret rules
// do not apply to that build and are checked here against that file too.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const dockerignorePath = fileURLToPath(new URL("../.dockerignore", import.meta.url));
const multinodeDockerignorePath = fileURLToPath(
  new URL("../examples/multinode/deploy/Dockerfile.dockerignore", import.meta.url)
);
// packages/core/provisioners/machine-images/omega-agent.Dockerfile builds "@omega/cli..." from a context
// trimmed by its own ignore file, which BuildKit uses INSTEAD of the root one.
const agentImageDockerignorePath = fileURLToPath(
  new URL("../packages/core/provisioners/machine-images/omega-agent.Dockerfile.dockerignore", import.meta.url)
);

// Repo paths a package build script reaches with ../../ outside packages/ (for example a copied SDK tree).
function buildInputsOutsidePackages() {
  const inputs = new Set();
  for (const entry of readdirSync(join(repoRoot, "packages"), { withFileTypes: true })) {
    const manifest = join(repoRoot, "packages", entry.name, "package.json");
    if (!entry.isDirectory() || !existsSync(manifest)) continue;
    const build = JSON.parse(readFileSync(manifest, "utf8")).scripts?.build;
    if (typeof build !== "string") continue;
    for (const [, path] of build.matchAll(/\.\.\/\.\.\/([A-Za-z0-9_.\/-]+)/g)) {
      const input = path.replace(/\/+$/, "");
      if (!input.startsWith("packages/")) inputs.add(input);
    }
  }
  return [...inputs].sort();
}

// Repo-relative files under a path (the path itself for a file), skipping interpreter caches.
function filesUnder(path) {
  const absolute = join(repoRoot, path);
  if (!statSync(absolute).isDirectory()) return [path];
  return readdirSync(absolute, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(repoRoot, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .filter((file) => !file.split("/").includes("__pycache__"));
}

function readPatterns(path = dockerignorePath) {
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const exclusion = line.startsWith("!");
      const body = (exclusion ? line.slice(1).trim() : line).replace(/^\/+/, "").replace(/\/+$/, "");
      return { exclusion, raw: line, regex: compile(body) };
    });
}

// Port of moby/patternmatcher's pattern compilation for the syntax used here.
function compile(pattern) {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") index += 1;
        source += index + 1 >= pattern.length ? ".*" : "(.*/)?";
      } else {
        source += "[^/]*";
      }
    } else if (character === "?") {
      source += "[^/]";
    } else if (character === "[" || character === "]") {
      source += character;
    } else {
      source += character.replace(/[.+^${}()|\\]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`);
}

// moby/patternmatcher MatchesOrParentMatches: last matching pattern wins, and a
// pattern that matches any parent directory matches the file.
function isExcluded(patterns, file) {
  const parents = file.split("/").slice(0, -1);
  let excluded = false;
  for (const pattern of patterns) {
    if (pattern.exclusion !== excluded) continue;
    let match = pattern.regex.test(file);
    for (let depth = 1; !match && depth <= parents.length; depth += 1) {
      match = pattern.regex.test(parents.slice(0, depth).join("/"));
    }
    if (match) excluded = !pattern.exclusion;
  }
  return excluded;
}

test("local secrets and memory backups never enter the build context", () => {
  const patterns = readPatterns();
  const hazards = [
    ".env",
    ".env.local",
    ".env.production",
    "packages/cli/.env",
    "packages/cli/.env.local",
    "backup.json",
    "memory-backup.json",
    "packages/cli/memory-backup.json",
    "exports/team-backup.json",
    ".omega/memory.json",
    "packages/cli/.omega/memory.json",
    "packages/cli/scripts/tui-e2e/.omega/state.json"
  ];
  const leaked = hazards.filter((file) => !isExcluded(patterns, file));
  assert.deepEqual(leaked, [], `.dockerignore lets these into the image: ${leaked.join(", ")}`);
});

test("the build inputs and the env example stay in the build context", () => {
  const patterns = readPatterns();
  const required = [
    ".env.example",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "Dockerfile",
    "packages/cli/package.json",
    "packages/cli/src/index.ts",
    "packages/core/src/index.ts",
    "docs/public-docs/deployment.md"
  ];
  const dropped = required.filter((file) => isExcluded(patterns, file));
  assert.deepEqual(dropped, [], `.dockerignore drops these build inputs: ${dropped.join(", ")}`);
});

test("the multinode image's own ignore file keeps local secrets and memory backups out", () => {
  const patterns = readPatterns(multinodeDockerignorePath);
  // Everything at the root is denied by `*`; the hazards are inside the trees it re-admits.
  const hazards = [
    ".env",
    "backup.json",
    "memory-backup.json",
    "packages/core/.env",
    "packages/core/.env.local",
    "packages/memory/.env.production",
    "scripts/.env",
    "examples/multinode/.env",
    "examples/multinode/deploy/.env.local",
    "packages/core/memory-backup.json",
    "examples/multinode/team-backup.json",
    "packages/core/.omega/memory.json",
    "examples/multinode/.omega/state.json"
  ];
  const leaked = hazards.filter((file) => !isExcluded(patterns, file));
  assert.deepEqual(leaked, [], `Dockerfile.dockerignore lets these into the image: ${leaked.join(", ")}`);
});

test("the multinode image's own ignore file keeps its build inputs", () => {
  const patterns = readPatterns(multinodeDockerignorePath);
  const required = [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.base.json",
    "packages/cli/package.json",
    "packages/core/package.json",
    "packages/core/src/index.ts",
    "packages/memory/src/index.ts",
    "scripts/check-dockerignore.test.mjs",
    "examples/multinode/node.mjs",
    "examples/multinode/pg-client.mjs"
  ];
  const dropped = required.filter((file) => isExcluded(patterns, file));
  assert.deepEqual(dropped, [], `Dockerfile.dockerignore drops these build inputs: ${dropped.join(", ")}`);
});

test("the agent image's ignore file admits every build input a package copies from outside packages/", () => {
  const patterns = readPatterns(agentImageDockerignorePath);
  const inputs = buildInputsOutsidePackages();
  // Guard the scan itself: studio-adapter-bridge's build copies the Python bridge from sdks/.
  assert.ok(inputs.includes("sdks/python/omega_bridge"), `build-script scan found: ${inputs.join(", ")}`);
  const dropped = inputs.flatMap(filesUnder).filter((file) => isExcluded(patterns, file));
  assert.deepEqual(dropped, [], `omega-agent.Dockerfile.dockerignore drops these build inputs: ${dropped.join(", ")}`);
});

test("the agent image's ignore file keeps caches, other SDKs and local secrets out", () => {
  const patterns = readPatterns(agentImageDockerignorePath);
  const hazards = [
    ".env",
    "memory-backup.json",
    "sdks/python/omega_bridge/__pycache__/__init__.cpython-312.pyc",
    "sdks/python/omega_bridge/adapters/__pycache__/crewai.cpython-312.pyc",
    "sdks/python/omega_bridge/node_modules/x/index.js",
    "sdks/python/omega_bridge/.omega/state.json",
    "sdks/typescript/package.json"
  ];
  const leaked = hazards.filter((file) => !isExcluded(patterns, file));
  assert.deepEqual(leaked, [], `omega-agent.Dockerfile.dockerignore lets these into the image: ${leaked.join(", ")}`);
});

test("every allowlist ignore file admits the pnpm patches the lockfile needs", () => {
  // pnpm applies pnpm.patchedDependencies at install time, so a --frozen-lockfile install fails with
  // ENOENT when an image's build context leaves a patch file out.
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
  const patchFiles = Object.values(manifest.pnpm?.patchedDependencies ?? {});
  for (const path of [multinodeDockerignorePath, agentImageDockerignorePath]) {
    const dropped = patchFiles.filter((file) => isExcluded(readPatterns(path), file));
    assert.deepEqual(dropped, [], `${path} drops these pnpm patches: ${dropped.join(", ")}`);
  }
});

test("the matcher follows Docker's rules on known cases", () => {
  const patterns = [
    { exclusion: false, regex: compile("**/node_modules") },
    { exclusion: false, regex: compile(".omega") },
    { exclusion: false, regex: compile(".env.*") },
    { exclusion: true, regex: compile(".env.example") }
  ];
  assert.equal(isExcluded(patterns, "packages/cli/node_modules/x/index.js"), true);
  assert.equal(isExcluded(patterns, "node_modules/x/index.js"), true);
  assert.equal(isExcluded(patterns, ".omega/memory.json"), true);
  assert.equal(isExcluded(patterns, "packages/cli/.omega/memory.json"), false);
  assert.equal(isExcluded(patterns, ".env.local"), true);
  assert.equal(isExcluded(patterns, ".env.example"), false);
  assert.equal(isExcluded(patterns, "packages/cli/.env.local"), false);
});
