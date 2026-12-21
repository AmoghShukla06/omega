// ARCHITECTURE.md's repository map must name every workspace package and every
// tracked top-level folder, and its relative links must resolve, so a new
// contributor can go from CONTRIBUTING.md to the right package.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const architecture = readFileSync(join(root, "ARCHITECTURE.md"), "utf8");
const contributing = readFileSync(join(root, "CONTRIBUTING.md"), "utf8");

function section(markdown, heading) {
  const start = markdown.indexOf(`\n${heading}\n`);
  assert.notEqual(start, -1, `ARCHITECTURE.md has no "${heading}" section`);
  const rest = markdown.slice(start + heading.length + 2);
  const next = rest.search(/\n#{1,3} /);
  return next === -1 ? rest : rest.slice(0, next);
}

function firstColumn(table) {
  return new Set(
    [...table.matchAll(/^\| `([^`]+)` \|/gm)].map((match) => match[1].replace(/\/$/, ""))
  );
}

function trackedTopLevelFolders() {
  try {
    return execFileSync("git", ["ls-tree", "-d", "--name-only", "HEAD"], {
      cwd: root,
      encoding: "utf8"
    })
      .split("\n")
      .filter(Boolean);
  } catch {
    // Not a git checkout (an exported tarball): fall back to the directories on disk.
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && ![".git", "node_modules"].includes(entry.name))
      .map((entry) => entry.name);
  }
}

test("the package table names every directory in packages/", () => {
  const listed = firstColumn(section(architecture, "### Packages"));
  const packages = readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, "packages", entry.name, "package.json")))
    .map((entry) => entry.name);
  assert.deepEqual(packages.filter((name) => !listed.has(name)), [], "packages missing from the map");
  assert.deepEqual([...listed].filter((name) => !packages.includes(name)), [], "map rows with no package");
});

test("the package table lists each package's workspace dependencies and an entry file that exists", () => {
  const rows = section(architecture, "### Packages")
    .split("\n")
    .filter((line) => /^\| `[^`]+` \|/.test(line));
  const names = new Map();
  for (const directory of readdirSync(join(root, "packages"))) {
    const manifest = join(root, "packages", directory, "package.json");
    if (existsSync(manifest)) names.set(JSON.parse(readFileSync(manifest, "utf8")).name, directory);
  }
  for (const row of rows) {
    const [, directory, , dependsOn, startAt] = row.split("|").map((cell) => cell.trim());
    const name = directory.replaceAll("`", "");
    const manifest = JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf8"));
    const workspaceDependencies = Object.keys({
      ...manifest.dependencies,
      ...manifest.peerDependencies
    })
      .filter((dependency) => names.has(dependency))
      .map((dependency) => names.get(dependency));
    if (dependsOn !== "see the graph above") {
      const listed = dependsOn === "none" ? [] : dependsOn.split(",").map((cell) => cell.trim());
      assert.deepEqual(listed.sort(), workspaceDependencies.sort(), `${name}: dependency column`);
    }
    for (const file of startAt.matchAll(/`([^`]+)`/g)) {
      assert.ok(existsSync(join(root, "packages", name, file[1])), `${name}: ${file[1]} does not exist`);
    }
  }
});

test("the folder table names every tracked top-level folder", () => {
  const listed = firstColumn(section(architecture, "### Top-level folders"));
  const folders = trackedTopLevelFolders();
  assert.deepEqual(folders.filter((name) => !listed.has(name)), [], "folders missing from the map");
  assert.deepEqual([...listed].filter((name) => !folders.includes(name)), [], "map rows with no folder");
});

test("ARCHITECTURE.md and CONTRIBUTING.md link the package reference pages, and relative links resolve", () => {
  for (const [file, markdown] of [
    ["ARCHITECTURE.md", architecture],
    ["CONTRIBUTING.md", contributing]
  ]) {
    assert.match(markdown, /\]\(docs\/public-docs\/reference\/packages\/\)/, `${file} links the package pages`);
    for (const [, target] of markdown.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/i.test(target)) continue;
      assert.ok(existsSync(join(root, target)), `${file}: link target ${target} does not exist`);
    }
  }
  assert.match(contributing, /\]\(ARCHITECTURE\.md#repository-map\)/);
});
