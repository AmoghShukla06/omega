// every file the deploy pipeline parses (JSON, pnpm-lock YAML, pyproject TOML) and every value it checks
// after parsing reports what is wrong by the parser's kind of error, its line and column, or the field name and the
// shape it expects: never a marker the file holds, never the one character V8's "Unexpected token 'x'" names, and
// never a value read from the file. Temp-dir files only; the TOML case runs the generated exporter with python3 -I.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EMPTY_BUILD_CONFIG } from "./build-config.js";
import { containerImageOf } from "./container-dockerfile.js";
import { readNpmLockRoot } from "./deps/lock-npm.js";
import { readPnpmLockRoot } from "./deps/lock-pnpm.js";
import { lockMismatch } from "./deps/install-plan.js";
import { readPackageManifest, specProblem } from "./deps/package-manifest.js";
import { readLocalRecord, recordDirectory } from "./local-record.js";
import { writeRuntimeImageMarker } from "./runtime-source.js";
import { pythonDependenciesStage } from "./stages/python-dependencies.js";

/** [label, file content, strings the message must never hold, what the reason must say]. */
const BAD_JSON: ReadonlyArray<readonly [string, string, readonly string[], string]> = [
  ["short whole-source file", '{"a":Z1286M}', ["Z1286M", "'Z'"], "JSON Unexpected character"],
  ["marker as the bad value", '{"pad":"aaaaaaaaaaaaaaaaaaaaaaaaaaaa","k":OMEGA_1286_JSON_MARK}', ["OMEGA_1286_JSON_MARK", "'O'"], "JSON Unexpected character"],
  ["one-byte token", '{"a":q}', ["'q'", '"{"a":q}"'], "JSON Unexpected character"],
  ["message without the excerpt clause", "undefined", ["undefined"], "JSON syntax error"],
  ["missing comma on line 3", '{\n  "a": 1\n  "b": 2\n}', [], "JSON Expected ',' or '}' after property value at line 3 column 3"]
];

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function temp(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-deploy-parse-"));
  roots.push(root);
  return root;
}

function put(root: string, file: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}

function thrown(run: () => unknown): string {
  try { run(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  throw new Error("expected an error");
}

function expectClean(message: string, forbidden: readonly string[]): void {
  for (const marker of forbidden) expect(message).not.toContain(marker);
}

describe.each(BAD_JSON)("deploy JSON parse errors quote nothing from the file: %s", (_label, content, forbidden, reason) => {
  it("omega.studio.json read for the bridge image", () => {
    const root = temp();
    put(root, "omega.studio.json", content);
    const message = thrown(() => containerImageOf(root));
    expect(message).toContain(`omega.studio.json is not valid JSON: ${reason}`);
    expectClean(message, forbidden);
  });

  it("a local deployment's deployment.json", () => {
    const root = temp();
    put(recordDirectory(root, "demo"), "deployment.json", content);
    const message = thrown(() => readLocalRecord(root, "demo"));
    expect(message).toContain(`deployment.json is not valid JSON: ${reason}`);
    expectClean(message, forbidden);
  });

  it("the staged CLI's package.json", () => {
    const target = temp();
    put(target, "package.json", content);
    const message = thrown(() => writeRuntimeImageMarker(target));
    expect(message).toContain(`package.json is not valid JSON: ${reason}`);
    expectClean(message, forbidden);
  });
});

describe("deploy values checked after parsing are never echoed", () => {
  it.each([
    ["a marker", '"OMEGA_1286_LOCK_MARK"', ["OMEGA_1286_LOCK_MARK"]],
    ["a one-byte string", '"Q"', ['"Q"']],
    ["an object", '{"k":"OMEGA_1286_LOCK_OBJ"}', ["OMEGA_1286_LOCK_OBJ"]]
  ])("package-lock.json lockfileVersion as %s", (_label, version, forbidden) => {
    const message = thrown(() => readNpmLockRoot(`{"lockfileVersion":${version},"packages":{"":{}}}`));
    expect(message).toContain("package-lock.json");
    expect(message).toContain("lockfileVersion");
    expectClean(message, forbidden);
  });

  it("package-lock.json lockfileVersion 1 is named: a small integer is the field's documented shape", () => {
    expect(thrown(() => readNpmLockRoot('{"lockfileVersion":1,"packages":{"":{}}}'))).toContain("lockfileVersion 1,");
  });

  it.each([
    ["markers", "OMEGA_1286_PM_MARK", "OMEGA_1286_DEP_MARK", ["OMEGA_1286_PM_MARK", "OMEGA_1286_DEP_MARK"]],
    ["one-byte values", "Q", "R", ['"Q"', "dependencies.R"]]
  ])("package.json packageManager and a dependency entry holding %s", (_label, manager, dependency, forbidden) => {
    const root = temp();
    put(root, "package.json", JSON.stringify({ packageManager: manager, dependencies: { [dependency]: 1 } }));
    const { problems } = readPackageManifest(root);
    const message = problems.join("\n");
    expect(problems).toHaveLength(2);
    expect(message).toContain("package.json packageManager is not name@version");
    expect(message).toContain("package.json dependencies");
    expectClean(message, forbidden);
  });

  it.each([
    ["a marker", "OMEGA_1286_YAML_MARK", ["OMEGA_1286_YAML_MARK"]],
    ["a one-byte name", "q", ["dependencies.q", " q "]]
  ])("pnpm-lock.yaml entry without a specifier named by %s", (_label, name, forbidden) => {
    const lock = `lockfileVersion: '9.0'\nimporters:\n  '.':\n    dependencies:\n      ${name}:\n        version: 1.0.0\n`;
    const message = thrown(() => readPnpmLockRoot(lock));
    expect(message).toContain("pnpm-lock.yaml records an entry under dependencies without a specifier: YAML missing specifier at line 5 column 7");
    expectClean(message, forbidden);
  });
});

describe("pyproject.toml TOML errors in the image's exporter", () => {
  it.each([
    ["a marker", "OMEGA_1286_TOML_MARK"],
    ["a one-byte token", "Q"]
  ])("exit with the fixed fix and never the file's text on %s", (_label, marker) => {
    const root = temp();
    put(root, "pyproject.toml", `[project]\nname = "demo"\ndependencies = [${marker}]\n`);
    const stage = pythonDependenciesStage.plan({ root, build: EMPTY_BUILD_CONFIG });
    expect(stage).toBeDefined();
    const builder = temp();
    for (const [name, contents] of Object.entries(stage!.files)) put(builder, name, contents);
    const run = spawnSync(process.env.OMEGA_TEST_PYTHON || "python3", ["-I", "-B", "omega-pep621.py"], { cwd: builder, encoding: "utf8" });
    const output = `${run.stdout}${run.stderr}`;
    expect(run.status).not.toBe(0);
    expect(output).toContain("Add requirements.txt or move dependencies to [project].");
    expect(output).not.toContain(marker);
  });
});

describe("dependency names and specs read from package.json and the lockfile are shown only in their documented shapes", () => {
  it.each([
    ["a local path", "helpers", "file:../OMEGA_1286_PATH_MARK", ["OMEGA_1286_PATH_MARK"], "helpers is a local path"],
    ["a one-byte local path", "helpers", "file:Q", ["file:Q"], "helpers is a local path"],
    ["a workspace link", "shared-lib", "workspace:OMEGA_1286_WS_MARK", ["OMEGA_1286_WS_MARK"], "shared-lib is a workspace link"],
    ["a runtime-scope alias", "omega-core", "npm:@omega/core@OMEGA_1286_ALIAS_MARK", ["OMEGA_1286_ALIAS_MARK"], "omega-core is an alias of @omega/core"],
    ["a name that is not an npm package name", "OMEGA 1286:NAME/MARK", "file:../x", ["1286:NAME"], "is a local path"]
  ])("specProblem on %s", (_label, name, spec, forbidden, says) => {
    const message = specProblem(name, spec)!;
    expect(message).toContain(says);
    expectClean(message, forbidden);
  });

  it("specProblem still names a safe workspace or alias spec", () => {
    expect(specProblem("shared-lib", "workspace:*")).toContain('shared-lib is "workspace:*", a workspace link');
    expect(specProblem("omega-core", "npm:@omega/core@0.0.1")).toContain('omega-core is "npm:@omega/core@0.0.1", an alias of @omega/core');
  });

  it("lockMismatch names a mismatch without a spec or name outside the npm shapes", () => {
    const root = temp();
    put(root, "package.json", JSON.stringify({ dependencies: {
      "left-pad": "git+https://user:OMEGA_1286_URL_MARK@example.invalid/x.git", "OMEGA 1286:DEP": "1.0.0", zod: "^3.23.8", q: "file:Q"
    } }));
    const lock = JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { "left-pad": "1.0.0", zod: "OMEGA_1286_LOCK_SPEC", q: "1.0.0", "OMEGA 1286:LOCK": "1.0.0" } } } });
    const problems = lockMismatch("npm", lock, "package-lock.json", readPackageManifest(root).manifest!);
    const message = problems.join("\n");
    expect(problems).toHaveLength(5);
    expect(message).toContain("left-pad is");
    expect(message).toContain("zod is ^3.23.8 in package.json dependencies and");
    expectClean(message, ["OMEGA_1286_URL_MARK", "OMEGA 1286:DEP", "OMEGA_1286_LOCK_SPEC", "OMEGA 1286:LOCK", "file:Q"]);
  });

  it("pnpm-lock.yaml lockfileVersion is named only as a short version number", () => {
    const message = thrown(() => readPnpmLockRoot("lockfileVersion: 0.0000001286123\n"));
    expect(message).toContain("pnpm-lock.yaml");
    expect(message).toContain("written by pnpm 7 or older");
    expectClean(message, ["1286123"]);
    expect(thrown(() => readPnpmLockRoot("lockfileVersion: 5.4\n"))).toContain("pnpm-lock.yaml is lockfileVersion 5.4,");
  });
});
