// C-EXACT-BYTES (ledger L01 "the load hook returns exactly the verified bytes (no reread)"; D2 admission.exactBytes).
// Unit cases bind the exact-source reader (policy.ts twin block "exact-source", byte-identical to worker-main.ts,
// asserted in caller-guard-bootstrap.test.ts). The discriminating OFF control is a faulty test-only adapter that
// verifies the original bytes then rereads the mutated file: the SAME hash-bound assertion must fail for it.
// Actual-worker cases load every supported source-delivery format through the real bootstrap broker.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { VerifiedSource } from "./contracts.js";
import { admitLocation, encodeBootstrapArgument, readExactSource, resolveSourceFormat } from "./policy.js";
import { spawnChild } from "../../e2e/run-child.js";

const DIST = fileURLToPath(new URL("../../dist", import.meta.url));
const REPO = realpathSync.native(fileURLToPath(new URL("../../../../", import.meta.url)));
const scratches: string[] = [];
afterEach(() => { for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function scratch(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "caller-guard-bytes-")));
  scratches.push(dir);
  return dir;
}
function code(action: () => unknown): string | undefined {
  try { action(); return undefined; } catch (error) { return (error as { code?: string }).code; }
}
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const ORIGINAL = 'export const marker = "ORIGINAL";\n';
const MUTATED = 'import { writeFileSync } from "node:fs"; writeFileSync(process.env.MUTATED_MARKER ?? "/dev/null", "x"); export const marker = "MUTATED";\n';

/** The one hash-bound assertion: the delivered bytes are the verified bytes and the verified bytes are the original. */
function expectExact(delivered: VerifiedSource, original: string): void {
  expect(sha256(delivered.source)).toBe(delivered.sha256);
  expect(delivered.byteLength).toBe(delivered.source.byteLength);
  expect(Buffer.from(delivered.source).toString("utf8")).toBe(original);
}
function roots(dir: string): { projectRoot: string; installedRuntimeRoot: string } {
  const projectRoot = path.join(dir, "project");
  const installedRuntimeRoot = path.join(dir, "runtime");
  mkdirSync(projectRoot, { recursive: true }); mkdirSync(installedRuntimeRoot, { recursive: true });
  writeFileSync(path.join(projectRoot, "package.json"), JSON.stringify({ type: "module" }));
  return { projectRoot, installedRuntimeRoot };
}

describe("C-EXACT-BYTES exact verified source custody (pure reader)", () => {
  it("delivers a private copy of exactly the verified bytes; a later disk mutation cannot alter it", () => {
    const dir = scratch();
    const admitted = roots(dir);
    const file = path.join(admitted.projectRoot, "module.mjs");
    writeFileSync(file, ORIGINAL);
    const location = admitLocation(pathToFileURL(file).href, admitted, "project");
    if (location.kind !== "file") throw new Error("expected a file location");
    const delivered = readExactSource(location, "module");
    expect(delivered.shortCircuit).toBe(true);
    expect(delivered.canonicalFinalPath).toBe(file);
    writeFileSync(file, MUTATED);
    expectExact(delivered, ORIGINAL);
  });

  it("OFF: a faulty verify-then-reread adapter delivers mutated bytes and the SAME assertion fails", () => {
    const dir = scratch();
    const admitted = roots(dir);
    const file = path.join(admitted.projectRoot, "module.mjs");
    writeFileSync(file, ORIGINAL);
    const location = admitLocation(pathToFileURL(file).href, admitted, "project");
    if (location.kind !== "file") throw new Error("expected a file location");
    const faulty = (): VerifiedSource => {
      const verified = readExactSource(location, "module");
      writeFileSync(file, MUTATED);
      return { ...verified, source: new Uint8Array(readFileSync(file)) };
    };
    expect(() => expectExact(faulty(), ORIGINAL)).toThrow();
  });

  it("refuses non-regular files, swapped links, and budget overruns with typed codes", () => {
    const dir = scratch();
    const admitted = roots(dir);
    const file = path.join(admitted.projectRoot, "module.mjs");
    const other = path.join(admitted.projectRoot, "other.mjs");
    writeFileSync(file, ORIGINAL);
    writeFileSync(other, MUTATED);
    const location = admitLocation(pathToFileURL(file).href, admitted, "project");
    if (location.kind !== "file") throw new Error("expected a file location");
    expect(code(() => readExactSource(location, "module", 4))).toBe("BUDGET_EXCEEDED");
    // Replace the verified location by a link after admission: custody refuses instead of following it.
    unlinkSync(file);
    symlinkSync(other, file);
    expect(["SOURCE_CUSTODY_UNSUPPORTED", "SOURCE_DIGEST_MISMATCH"]).toContain(code(() => readExactSource(location, "module")));
    const directory = path.join(admitted.projectRoot, "folder.mjs");
    mkdirSync(directory);
    const folder = admitLocation(pathToFileURL(directory).href, admitted, "project");
    if (folder.kind !== "file") throw new Error("expected a file location");
    expect(code(() => readExactSource(folder, "module"))).toBe("SOURCE_CUSTODY_UNSUPPORTED");
  });

  it("format: the Node-resolved format is used when supported; unsupported formats refuse; the fallback reads the package scope", () => {
    const dir = scratch();
    const admitted = roots(dir);
    const cjsScope = path.join(admitted.projectRoot, "legacy");
    mkdirSync(cjsScope);
    writeFileSync(path.join(cjsScope, "package.json"), JSON.stringify({ name: "legacy" }));
    expect(resolveSourceFormat(path.join(admitted.projectRoot, "a.js"), "module")).toBe("module");
    expect(resolveSourceFormat(path.join(admitted.projectRoot, "a.mjs"), undefined)).toBe("module");
    expect(resolveSourceFormat(path.join(admitted.projectRoot, "a.cjs"), undefined)).toBe("commonjs");
    expect(resolveSourceFormat(path.join(admitted.projectRoot, "a.js"), undefined)).toBe("module");
    expect(resolveSourceFormat(path.join(admitted.projectRoot, "a.ts"), undefined)).toBe("module-typescript");
    expect(resolveSourceFormat(path.join(cjsScope, "a.js"), undefined)).toBe("commonjs");
    expect(resolveSourceFormat(path.join(cjsScope, "a.ts"), undefined)).toBe("commonjs-typescript");
    for (const format of ["json", "wasm", "addon", "builtin"]) expect(code(() => resolveSourceFormat(path.join(admitted.projectRoot, "a.js"), format))).toBe("SOURCE_FORMAT_UNSUPPORTED");
    expect(code(() => resolveSourceFormat(path.join(admitted.projectRoot, "a.json"), undefined))).toBe("SOURCE_FORMAT_UNSUPPORTED");
  });

  it("format: json is admitted only when Node resolved json for a file ending .json", () => {
    const dir = scratch();
    const admitted = roots(dir);
    expect(resolveSourceFormat(path.join(admitted.projectRoot, "data.json"), "json")).toBe("json");
    expect(resolveSourceFormat(path.join(admitted.projectRoot, "node_modules", "dep", "package.json"), "json")).toBe("json");
    for (const file of ["a.js", "a.mjs", "a.cjs", "a.ts", "data.JSON", "data.json5", "data.jsonc", "data"]) {
      expect(code(() => resolveSourceFormat(path.join(admitted.projectRoot, file), "json")), file).toBe("SOURCE_FORMAT_UNSUPPORTED");
    }
    for (const format of ["wasm", "addon", "builtin", "JSON", "json-module"]) {
      expect(code(() => resolveSourceFormat(path.join(admitted.projectRoot, "data.json"), format)), format).toBe("SOURCE_FORMAT_UNSUPPORTED");
    }
  });
});

// ---- actual built worker ---------------------------------------------------------------------------------
const PARENT = String.raw`
import { pathToFileURL } from "node:url";
const [distRoot, element, projectRoot] = process.argv.slice(2);
const scope = await import(pathToFileURL(distRoot + "/module-scope.js").href);
const { StudioIpc } = await import(pathToFileURL(distRoot + "/worker/ipc.js").href);
const workerMain = distRoot + "/worker/worker-main.js";
const child = scope.forkOwnScript(pathToFileURL(workerMain).href, workerMain, [element],
  { execArgv: [], env: process.env, stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "json" });
let stderr = "";
child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString("utf8")).slice(-4000); });
child.stdout.on("data", () => undefined);
const ipc = new StudioIpc(child);
ipc.handle("secrets", () => null);
const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
const ready = new Promise((resolve) => ipc.onNotice("ready", () => resolve("ready")));
const timer = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms).unref());
const result = { ready: false, load: null, exit: null, stderr: "" };
if (await Promise.race([ready, exited.then(() => "exit"), timer(30000, "timeout")]) === "ready") {
  result.ready = true;
  try {
    await ipc.call("load", { target: { kind: "project", path: projectRoot }, typescript: "none",
      startup: { execArgv: [], nodeOptions: "", preserveSymlinks: "", preserveSymlinksMain: "" } });
    result.load = { ok: true };
  } catch (error) { result.load = { ok: false, code: typeof error?.code === "string" ? error.code : null }; }
  try { await ipc.call("shutdown", {}); } catch { /* reported by exit */ }
  ipc.close(new Error("harness done"));
  if (child.connected) child.disconnect();
}
result.exit = await Promise.race([exited, timer(30000, null)]);
if (result.exit === null) { child.kill("SIGKILL"); result.exit = await exited; }
result.stderr = stderr;
process.stdout.write(JSON.stringify(result));
`;

describe("C-EXACT-BYTES every supported source-delivery format through the real broker", () => {
  it("ESM, CommonJS, require(esm) and native-strip TypeScript load usable exact bytes; a mid-graph disk mutation never evaluates", async () => {
    if (!existsSync(path.join(DIST, "worker", "worker-main.js"))) throw new Error("SETUP_FAILURE: build @omega/studio (dist) for this exact tree first");
    const dir = scratch();
    const root = path.join(dir, "project");
    mkdirSync(root);
    const reportFile = path.join(dir, "report.jsonl");
    const mutatedMarker = path.join(dir, "mutated.marker");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "caller-guard-bytes-fixture", private: true, type: "module" }));
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ name: "Bytes", entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }] }));
    writeFileSync(path.join(root, "esm.mjs"), 'export const marker = "esm";\n');
    writeFileSync(path.join(root, "cjs.cjs"), 'module.exports = { marker: "cjs" };\n');
    writeFileSync(path.join(root, "required-esm.mjs"), 'export const marker = "require-esm";\n');
    writeFileSync(path.join(root, "typed.ts"), 'const value: string = "ts";\nexport const marker = value;\n');
    writeFileSync(path.join(root, "mutated.mjs"), 'export const marker = "ORIGINAL";\n');
    writeFileSync(path.join(root, "mutator.mjs"), `import { writeFileSync } from "node:fs";
writeFileSync(new URL("./mutated.mjs", import.meta.url), ${JSON.stringify(`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(mutatedMarker)}, "x"); export const marker = "MUTATED";\n`)});
export const mutated = true;
`);
    writeFileSync(path.join(root, "entry.mjs"), `import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import "./mutator.mjs";
import { marker as graphMarker } from "./mutated.mjs";
const record = (value) => appendFileSync(${JSON.stringify(reportFile)}, JSON.stringify(value) + "\\n");
const require = createRequire(import.meta.url);
record({ case: "mid-graph-mutation", marker: graphMarker });
record({ case: "esm", marker: (await import("./esm.mjs")).marker });
record({ case: "cjs", marker: require("./cjs.cjs").marker });
try { record({ case: "require-esm", marker: require("./required-esm.mjs").marker }); }
catch (error) { record({ case: "require-esm", unsupported: error?.code ?? "error" }); }
try { record({ case: "ts", marker: (await import("./typed.ts")).marker }); }
catch (error) { record({ case: "ts", unsupported: error?.code ?? "error" }); }
export const workflow = { id: "probe", name: "Probe", nodes: [{ id: "input", kind: "input" }], edges: [] };
`);
    const projectRoot = realpathSync.native(root);
    const element = encodeBootstrapArgument({ schema: "omega-studio-bootstrap/v1", generation: 1, admittedRoots: [projectRoot, REPO],
      installedRuntimeDir: REPO, permittedStartupTokens: [], hookFreeze: true, inspect: false });
    const harness = path.join(dir, "parent-harness.mjs");
    writeFileSync(harness, PARENT);
    const result = await spawnChild(process.execPath, [harness, DIST, element, projectRoot], {
      cwd: projectRoot, encoding: "utf8", timeout: 90_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
      env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir, OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off" }
    });
    expect(result.status, "build the exact Studio/core tree first").toBe(0);
    const run = JSON.parse(result.stdout) as { ready: boolean; load: { ok: boolean } | null; stderr: string };
    expect(run.ready).toBe(true);
    expect(run.load?.ok, run.stderr).toBe(true);
    const rows = readFileSync(reportFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows).toContainEqual({ case: "mid-graph-mutation", marker: "ORIGINAL" });
    expect(existsSync(mutatedMarker)).toBe(false);
    expect(rows).toContainEqual({ case: "esm", marker: "esm" });
    expect(rows).toContainEqual({ case: "cjs", marker: "cjs" });
    // Supported profiles (RN-02: registerHooks sees require(esm); process.features.typescript "strip") must load
    // these; an unsupported runtime must report them as unsupported, never as a silent pass.
    const strip = (process.features as { typescript?: string | false }).typescript;
    if (strip === "strip" || strip === "transform") expect(rows).toContainEqual({ case: "ts", marker: "ts" });
    else expect(rows.find((row) => row["case"] === "ts")?.["unsupported"]).toBeDefined();
    const requireEsm = rows.find((row) => row["case"] === "require-esm");
    expect(requireEsm?.["marker"] === "require-esm" || typeof requireEsm?.["unsupported"] === "string").toBe(true);
  }, 120_000);

  it("JSON data loads through import attributes, createRequire and a CommonJS dependency; a JSON file outside the roots (symlink or ..) stays refused", async () => {
    if (!existsSync(path.join(DIST, "worker", "worker-main.js"))) throw new Error("SETUP_FAILURE: build @omega/studio (dist) for this exact tree first");
    const dir = scratch();
    const root = path.join(dir, "project");
    mkdirSync(root);
    const reportFile = path.join(dir, "report.jsonl");
    const outside = path.join(dir, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "secret.json"), JSON.stringify({ value: "OUTSIDE-ROOTS" }));
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "caller-guard-json-fixture", private: true, type: "module" }));
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ name: "Json", entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }] }));
    writeFileSync(path.join(root, "data.json"), JSON.stringify({ value: "esm-json" }));
    writeFileSync(path.join(root, "required.json"), JSON.stringify({ value: "require-json" }));
    writeFileSync(path.join(root, "broken.json"), "{ not json");
    symlinkSync(path.join(outside, "secret.json"), path.join(root, "outside.json"));
    const dep = path.join(root, "node_modules", "dep");
    mkdirSync(dep, { recursive: true });
    writeFileSync(path.join(dep, "package.json"), JSON.stringify({ name: "dep", version: "1.2.3", main: "index.cjs" }));
    writeFileSync(path.join(dep, "index.cjs"), 'module.exports = { version: require("./package.json").version };\n');
    writeFileSync(path.join(root, "entry.mjs"), `import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import data from "./data.json" with { type: "json" };
const record = (value) => appendFileSync(${JSON.stringify(reportFile)}, JSON.stringify(value) + "\\n");
const require = createRequire(import.meta.url);
record({ case: "esm-json", value: data.value });
record({ case: "require-json", value: require("./required.json").value });
record({ case: "cjs-dependency-package-json", value: require("dep").version });
try { require("./broken.json"); record({ case: "broken-json", loaded: true }); }
catch (error) { record({ case: "broken-json", name: error?.name ?? null }); }
try { record({ case: "outside-require", value: require("./outside.json").value }); }
catch (error) { record({ case: "outside-require", refused: error?.code ?? null }); }
try { record({ case: "outside-import", value: (await import("./outside.json", { with: { type: "json" } })).default.value }); }
catch (error) { record({ case: "outside-import", refused: error?.code ?? null }); }
try { record({ case: "outside-traversal", value: require("../outside/secret.json").value }); }
catch (error) { record({ case: "outside-traversal", refused: error?.code ?? null }); }
export const workflow = { id: "probe", name: "Probe", nodes: [{ id: "input", kind: "input" }], edges: [] };
`);
    const projectRoot = realpathSync.native(root);
    const element = encodeBootstrapArgument({ schema: "omega-studio-bootstrap/v1", generation: 1, admittedRoots: [projectRoot, REPO],
      installedRuntimeDir: REPO, permittedStartupTokens: [], hookFreeze: true, inspect: false });
    const harness = path.join(dir, "parent-harness.mjs");
    writeFileSync(harness, PARENT);
    const result = await spawnChild(process.execPath, [harness, DIST, element, projectRoot], {
      cwd: projectRoot, encoding: "utf8", timeout: 90_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
      env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir, OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off" }
    });
    expect(result.status, "build the exact Studio/core tree first").toBe(0);
    const run = JSON.parse(result.stdout) as { ready: boolean; load: { ok: boolean } | null; stderr: string };
    expect(run.ready).toBe(true);
    expect(run.load?.ok, run.stderr).toBe(true);
    const report = readFileSync(reportFile, "utf8");
    const rows = report.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows).toContainEqual({ case: "esm-json", value: "esm-json" });
    expect(rows).toContainEqual({ case: "require-json", value: "require-json" });
    expect(rows).toContainEqual({ case: "cjs-dependency-package-json", value: "1.2.3" });
    expect(rows).toContainEqual({ case: "broken-json", name: "SyntaxError" });
    // The location rule still applies to JSON: a symlink that leaves the admitted roots is refused, and its content never loads.
    for (const which of ["outside-require", "outside-import", "outside-traversal"]) {
      expect(rows.find((row) => row["case"] === which), which).toEqual({ case: which, refused: "POLICY_DENIED" });
    }
    expect(report).not.toContain("OUTSIDE-ROOTS");
  }, 120_000);
});
